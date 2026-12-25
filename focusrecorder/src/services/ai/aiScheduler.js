/**
 * AiWorkloadScheduler — Shared single-flight coordinator for heavy local AI stages.
 * Enforces maxConcurrentHeavy = 1, terminates workers cleanly between stages,
 * preempts/blocks heavy AI work whenever recording or video export is active,
 * and supports AbortController cancellation and isolated error recovery.
 */
export class AiWorkloadScheduler {
  constructor() {
    this.maxConcurrentHeavy = 1;
    this._busySources = new Set();
    this.activeJob = null;
    this.queue = [];
    this.history = [];
    this._draining = false;
    this._listeners = new Set();
  }

  get captureOrExportActive() {
    return this._busySources.size > 0;
  }

  getBusyReasons() {
    return [...this._busySources];
  }

  setBusy(sourceKey, active) {
    if (!sourceKey) return;
    if (active) {
      this._busySources.add(sourceKey);
      // Preempt any active heavy AI job immediately so capture/export never contend for RAM/CPU
      if (this.activeJob) {
        this.activeJob.cancelled = true;
        this.activeJob.controller.abort(`Paused/cancelled for active ${sourceKey}`);
      }
      // Reject/cancel queued jobs with recoverable status so UI stays accurate
      while (this.queue.length > 0) {
        const queued = this.queue.shift();
        queued.cancelled = true;
        queued.controller.abort(`Blocked by active ${sourceKey}`);
        if (queued.signal) queued.signal.removeEventListener("abort", queued.onExternalAbort);
        queued.resolvePromise({
          ok: false,
          status: "cancelled",
          recoverable: true,
          recordingId: queued.recordingId,
          completedStages: [],
          error: `Blocked by active ${sourceKey}`,
        });
      }
    } else {
      this._busySources.delete(sourceKey);
      if (!this.captureOrExportActive) {
        this._scheduleDrain();
      }
    }
    this._notify();
  }

  subscribe(listener) {
    if (typeof listener !== "function") return () => {};
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  _notify() {
    const snapshot = this.getState();
    for (const fn of this._listeners) {
      try {
        fn(snapshot);
      } catch {
        /* ignore subscriber error */
      }
    }
  }

  getState() {
    return {
      captureOrExportActive: this.captureOrExportActive,
      busyReasons: this.getBusyReasons(),
      activeJobId: this.activeJob?.recordingId ?? null,
      activeStage: this.activeJob?.currentStage ?? null,
      queuedIds: this.queue.map((j) => j.recordingId),
    };
  }

  enqueue(recordingId, stages, options = {}) {
    if (recordingId == null) {
      return Promise.reject(new Error("recordingId is required"));
    }
    const { onProgress = null, signal = null } = options;

    if (this.captureOrExportActive) {
      return Promise.resolve({
        ok: false,
        status: "blocked",
        recoverable: true,
        recordingId,
        completedStages: [],
        error: `AI processing is paused while ${this.getBusyReasons().join(" / ")} is active.`,
      });
    }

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
        status: "cancelled",
        recoverable: true,
        recordingId,
        completedStages: [],
        error: "Cancelled before scheduling",
      });
    }

    let resolvePromise;
    const promise = new Promise((resolve) => {
      resolvePromise = resolve;
    });

    const controller = new AbortController();
    const onExternalAbort = () => controller.abort(signal.reason ?? "Cancelled by user");
    if (signal) {
      signal.addEventListener("abort", onExternalAbort, { once: true });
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
    this._notify();
    this._scheduleDrain();
    return promise;
  }

  cancel(recordingId) {
    if (this.activeJob && String(this.activeJob.recordingId) === String(recordingId)) {
      this.activeJob.cancelled = true;
      this.activeJob.controller.abort("Cancelled by user");
      this._notify();
      return true;
    }
    const idx = this.queue.findIndex((j) => String(j.recordingId) === String(recordingId));
    if (idx >= 0) {
      const [removed] = this.queue.splice(idx, 1);
      removed.cancelled = true;
      removed.controller.abort("Cancelled while queued");
      if (removed.signal) removed.signal.removeEventListener("abort", removed.onExternalAbort);
      removed.resolvePromise({
        ok: false,
        status: "cancelled",
        recoverable: true,
        recordingId,
        completedStages: [],
        error: "Cancelled while queued",
      });
      this._notify();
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
    this._notify();
    const tJobStart = performance.now();

    const emit = (stage, status, progressPct, detail = "") => {
      if (typeof job.onProgress === "function") {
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
          throw new Error(
            this.captureOrExportActive ? "Paused for active recording or export" : "Cancelled"
          );
        }

        const stageDef = job.stages[i];
        job.currentStage = stageDef.name;
        this._notify();
        const basePct = Math.round((i / totalStages) * 100);
        emit(stageDef.name, "running", basePct, `Running ${stageDef.name}`);

        const cleanupHooks = [];
        const registerCleanup = (fn) => {
          if (typeof fn === "function") {
            cleanupHooks.push(fn);
          }
        };

        const stageStart = performance.now();
        try {
          const out = await stageDef.run({
            signal: job.controller.signal,
            previousResults: job.results,
            registerCleanup,
            reportStageProgress: (subFraction, detail) => {
              const pct = Math.min(
                99,
                Math.round(((i + Math.max(0, Math.min(1, subFraction))) / totalStages) * 100)
              );
              emit(stageDef.name, "running", pct, detail);
            },
          });

          if (job.controller.signal.aborted) {
            throw new Error("Cancelled");
          }
          job.results[stageDef.name] = out;
          job.completedStages.push({
            name: stageDef.name,
            elapsedMs: performance.now() - stageStart,
          });
          emit(
            stageDef.name,
            "done",
            Math.round(((i + 1) / totalStages) * 100),
            `Completed ${stageDef.name}`
          );
        } finally {
          for (const fn of cleanupHooks.reverse()) {
            await Promise.resolve().then(() => fn()).catch(() => {});
          }
        }
      }

      const finalOutcome = {
        ok: true,
        status: "completed",
        recordingId: job.recordingId,
        completedStages: job.completedStages,
        results: job.results,
        totalElapsedMs: performance.now() - tJobStart,
      };
      this.history.push({
        recordingId: job.recordingId,
        status: "completed",
        totalElapsedMs: finalOutcome.totalElapsedMs,
      });
      emit("complete", "completed", 100, "AI Notes ready");
      job.resolvePromise(finalOutcome);
    } catch (err) {
      const isCancel = job.cancelled || job.controller.signal.aborted;
      const status = isCancel ? "cancelled" : "failed";
      const msg = String(err?.message ?? err);
      emit(job.currentStage ?? "scheduler", status, 0, msg);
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
      if (job.signal) job.signal.removeEventListener("abort", job.onExternalAbort);
      this.activeJob = null;
      this._notify();
      this._scheduleDrain();
    }
  }
}

export const aiScheduler = new AiWorkloadScheduler();
