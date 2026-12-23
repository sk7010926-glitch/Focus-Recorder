/**
 * AiWorkloadScheduler — Shared single-flight coordinator for heavy browser-local AI stages.
 * Guarantees at most ONE heavy WASM model (Whisper OR Tesseract OCR OR FFmpeg export) runs
 * at any instant, enforces explicit worker termination between stages, and supports cancellation
 * and isolated error recovery so capture/export remain responsive and memory bounded.
 */
export class AiWorkloadScheduler {
  constructor(options = {}) {
    this.maxConcurrentHeavy = 1;
    this.captureOrExportActive = Boolean(options.captureOrExportActive);
    this.activeJob = null;
    this.queue = [];
    this.history = [];
    this._draining = false;
    this._activeCleanups = new Set();
  }

  setCaptureOrExportActive(active) {
    this.captureOrExportActive = Boolean(active);
    if (!this.captureOrExportActive) {
      this._scheduleDrain();
    }
  }

  getState() {
    return {
      captureOrExportActive: this.captureOrExportActive,
      activeJobId: this.activeJob?.recordingId ?? null,
      activeStage: this.activeJob?.currentStage ?? null,
      queuedIds: this.queue.map((j) => j.recordingId),
    };
  }

  enqueue(recordingId, stages, options = {}) {
    if (!recordingId) {
      return Promise.reject(new Error('recordingId is required'));
    }
    const { onProgress = null, signal = null } = options;

    // Deduplicate identical active or queued recording jobs unless already terminal
    if (this.activeJob?.recordingId === recordingId) {
      return this.activeJob.promise;
    }
    const existing = this.queue.find((j) => j.recordingId === recordingId);
    if (existing) {
      return existing.promise;
    }

    if (signal?.aborted) {
      return Promise.resolve({
        ok: false,
        status: 'cancelled',
        recordingId,
        completedStages: [],
        error: 'Aborted before scheduling',
      });
    }

    let resolvePromise;
    const promise = new Promise((resolve) => {
      resolvePromise = resolve;
    });

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(signal.reason ?? 'Cancelled by user');
    if (signal) {
      signal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const job = {
      recordingId,
      stages,
      onProgress,
      controller,
      signal,
      onExternalAbort,
      currentStage: null,
      completedStages: [],
      results: {},
      promise,
      resolvePromise,
      cancelled: false,
    };

    this.queue.push(job);
    this._scheduleDrain();
    return promise;
  }

  cancel(recordingId) {
    if (this.activeJob?.recordingId === recordingId) {
      this.activeJob.cancelled = true;
      this.activeJob.controller.abort('Cancelled while running');
      return true;
    }
    const idx = this.queue.findIndex((j) => j.recordingId === recordingId);
    if (idx >= 0) {
      const [removed] = this.queue.splice(idx, 1);
      removed.cancelled = true;
      removed.controller.abort('Cancelled while queued');
      if (removed.signal) removed.signal.removeEventListener('abort', removed.onExternalAbort);
      removed.resolvePromise({
        ok: false,
        status: 'cancelled',
        recordingId,
        completedStages: [],
        error: 'Cancelled while queued',
      });
      return true;
    }
    return false;
  }

  _scheduleDrain() {
    if (this._draining || this.activeJob || this.captureOrExportActive || this.queue.length === 0) {
      return;
    }
    this._draining = true;
    queueMicrotask(() => {
      this._draining = false;
      void this._runNext();
    });
  }

  async _runNext() {
    if (this.activeJob || this.captureOrExportActive || this.queue.length === 0) return;

    const job = this.queue.shift();
    this.activeJob = job;
    const tJobStart = performance.now();

    const emit = (stage, status, progressPct, detail = '') => {
      if (typeof job.onProgress === 'function') {
        job.onProgress({
          recordingId: job.recordingId,
          stage,
          status,
          progressPct,
          detail,
          elapsedMs: performance.now() - tJobStart,
        });
      }
    };

    try {
      const totalStages = Math.max(1, job.stages.length);
      for (let i = 0; i < job.stages.length; i += 1) {
        if (job.controller.signal.aborted || this.captureOrExportActive) {
          throw new Error(this.captureOrExportActive ? 'Paused/aborted for active recording/export' : 'Cancelled');
        }

        const stageDef = job.stages[i];
        job.currentStage = stageDef.name;
        const basePct = Math.round((i / totalStages) * 100);
        emit(stageDef.name, 'running', basePct, `Starting ${stageDef.name}`);

        const cleanupHooks = [];
        const registerCleanup = (fn) => {
          if (typeof fn === 'function') {
            cleanupHooks.push(fn);
            this._activeCleanups.add(fn);
          }
        };

        const stageStart = performance.now();
        try {
          const out = await stageDef.run({
            signal: job.controller.signal,
            previousResults: job.results,
            registerCleanup,
            reportStageProgress: (subFraction, detail) => {
              const pct = Math.min(99, Math.round(((i + Math.max(0, Math.min(1, subFraction))) / totalStages) * 100));
              emit(stageDef.name, 'running', pct, detail);
            },
          });

          if (job.controller.signal.aborted) {
            throw new Error('Cancelled');
          }
          job.results[stageDef.name] = out;
          job.completedStages.push({
            name: stageDef.name,
            elapsedMs: performance.now() - stageStart,
          });
          emit(stageDef.name, 'done', Math.round(((i + 1) / totalStages) * 100), `Completed ${stageDef.name}`);
        } finally {
          // Mandatory cleanup/termination between sequential stages to keep peak WASM RAM bounded
          for (const fn of cleanupHooks.reverse()) {
            this._activeCleanups.delete(fn);
            await Promise.resolve().then(() => fn()).catch(() => {});
          }
        }
      }

      const finalOutcome = {
        ok: true,
        status: 'completed',
        recordingId: job.recordingId,
        completedStages: job.completedStages,
        results: job.results,
        totalElapsedMs: performance.now() - tJobStart,
      };
      this.history.push({ recordingId: job.recordingId, status: 'completed', totalElapsedMs: finalOutcome.totalElapsedMs });
      emit('complete', 'completed', 100, 'All stages complete');
      job.resolvePromise(finalOutcome);
    } catch (err) {
      const isCancel = job.cancelled || job.controller.signal.aborted;
      const status = isCancel ? 'cancelled' : 'failed';
      const msg = String(err?.message ?? err);
      emit(job.currentStage ?? 'scheduler', status, 0, msg);
      const outcome = {
        ok: false,
        status,
        recoverable: true,
        recordingId: job.recordingId,
        failedStage: job.currentStage,
        completedStages: job.completedStages,
        partialResults: job.results,
        error: msg,
        totalElapsedMs: performance.now() - tJobStart,
      };
      this.history.push({ recordingId: job.recordingId, status, failedStage: job.currentStage });
      job.resolvePromise(outcome);
    } finally {
      if (job.signal) job.signal.removeEventListener('abort', job.onExternalAbort);
      this.activeJob = null;
      this._scheduleDrain();
    }
  }
}
