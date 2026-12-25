import { useState, useEffect, useMemo, useRef } from "react";
import { getAiNotes, deleteAiNotes } from "../services/db";
import { aiScheduler } from "../services/ai/aiScheduler";
import {
  generateAiNotesForRecording,
  cancelAiNotesForRecording,
} from "../services/ai/aiPipelineService";
import {
  mapMultimodalItemsToEditedTimeline,
  mapTranscriptToEditedTimeline,
} from "../services/ai/timelineMapper";

function formatTs(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) return "00:00";
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) {
    return `${h}:${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
  }
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

const PROVENANCE_LABEL = {
  combined: "Combined",
  combined_conflict: "Combined",
  aligned: "Combined",
  transcript: "Spoken",
  spoken: "Spoken",
  asr: "Spoken",
  ocr: "Visual",
  visual: "Visual",
};

const PIPELINE_STEPS = [
  { id: "asr", label: "1. Speech" },
  { id: "ocr", label: "2. OCR" },
  { id: "synthesis", label: "3. Notes" },
];

function resolveStepStatus(stepId, currentStage) {
  const order = ["asr", "ocr", "synthesis", "complete"];
  const curIdx = order.indexOf(currentStage);
  const stepIdx = order.indexOf(stepId);
  if (curIdx < 0) return "pending";
  if (stepIdx < curIdx) return "done";
  if (stepIdx === curIdx) return "active";
  return "pending";
}

function TimestampChip({ item, clips, onSeekTimestamp }) {
  const mapped = useMemo(() => {
    const start = item?.seekOrigTime ?? item?.timestamp?.[0] ?? item?.start ?? 0;
    if (item?.seekEditedTime !== undefined && item?.seekOrigTime !== undefined) {
      return {
        status: item.status ?? "active",
        orig: item.seekOrigTime,
        edited: item.seekEditedTime,
      };
    }
    const [single] = mapMultimodalItemsToEditedTimeline(
      [{ start, end: item?.end ?? start }],
      clips
    );
    return {
      status: single?.status ?? "active",
      orig: single?.seekOrigTime ?? start,
      edited: single?.seekEditedTime ?? start,
    };
  }, [item, clips]);

  if (mapped.status === "trimmed" || mapped.orig == null) {
    return (
      <span className="ai-ts-chip trimmed" title="Cut from edited timeline">
        {formatTs(item?.timestamp?.[0] ?? item?.start ?? 0)} (Cut)
      </span>
    );
  }

  return (
    <button
      type="button"
      className="ai-ts-chip"
      onClick={() => onSeekTimestamp(mapped.orig, mapped.edited)}
      title={`Jump to ${formatTs(mapped.edited)} edited (${formatTs(mapped.orig)} original)`}
    >
      ⏱ {formatTs(mapped.edited)}
      {mapped.status === "split_gap" ? " · Split" : ""}
    </button>
  );
}

export default function AiNotesPanel({
  recordingId,
  sourceBlob,
  clips,
  duration,
  currentEditedTime = 0,
  isExporting,
  onSeekTimestamp,
}) {
  const [aiRecord, setAiRecord] = useState(null);
  const [loadingDb, setLoadingDb] = useState(true);
  const [activeTab, setActiveTab] = useState("multimodal");
  const [isRunning, setIsRunning] = useState(false);
  const [progress, setProgress] = useState({ pct: 0, stage: "", detail: "" });
  const [runError, setRunError] = useState(null);
  const [runNotice, setRunNotice] = useState(null);
  const [schedulerState, setSchedulerState] = useState(() => aiScheduler.getState());
  const abortRef = useRef(null);

  useEffect(() => {
    const unsub = aiScheduler.subscribe(setSchedulerState);
    return unsub;
  }, []);

  useEffect(() => {
    let active = true;
    Promise.resolve().then(() => {
      if (!active) return;
      setLoadingDb(true);
      setRunError(null);
      setRunNotice(null);
    });

    getAiNotes(recordingId)
      .then((rec) => {
        if (!active) return;
        setAiRecord(rec || null);
        setLoadingDb(false);
      })
      .catch((err) => {
        if (!active) return;
        console.error("[AiNotesPanel] Failed loading saved AI notes:", err);
        setLoadingDb(false);
      });

    return () => {
      active = false;
      if (abortRef.current) {
        abortRef.current.abort("Panel closed");
        abortRef.current = null;
      }
      cancelAiNotesForRecording(recordingId);
    };
  }, [recordingId]);

  const blockedReason = useMemo(() => {
    if (isExporting) return "Video export is in progress. AI processing resumes when export finishes.";
    if (schedulerState.captureOrExportActive) {
      return `AI processing paused while ${schedulerState.busyReasons.join(" / ")} is active.`;
    }
    return null;
  }, [isExporting, schedulerState]);

  const handleGenerate = async () => {
    if (!sourceBlob || isRunning || blockedReason) return;
    const controller = new AbortController();
    abortRef.current = controller;

    setIsRunning(true);
    setRunError(null);
    setRunNotice(null);
    setProgress({ pct: 3, stage: "asr", detail: "Starting local AI pipeline…" });

    try {
      const outcome = await generateAiNotesForRecording({
        recordingId,
        blob: sourceBlob,
        clips,
        knownDurationSec: duration || 0,
        signal: controller.signal,
        onProgress: (ev) => {
          setProgress({
            pct: Number.isFinite(ev.progressPct) ? ev.progressPct : 0,
            stage: ev.stage || "",
            detail: ev.detail || "",
          });
        },
      });

      if (outcome.ok && outcome.results?.synthesis) {
        setAiRecord(outcome.results.synthesis);
        setRunNotice(
          `Completed offline in ${(outcome.totalElapsedMs / 1000).toFixed(1)} s (${outcome.results.synthesis.modelVersions?.asr || "Whisper Tiny q8"}).`
        );
      } else if (outcome.status === "cancelled") {
        setRunNotice("AI processing cancelled.");
      } else if (outcome.status === "blocked") {
        setRunError(outcome.error || "Paused while recording/export is active.");
      } else {
        setRunError(
          `AI stage "${outcome.failedStage || "unknown"}" failed: ${outcome.error || "Unknown error"}`
        );
      }
    } catch (err) {
      setRunError(err?.message || "Failed to generate AI notes.");
    } finally {
      if (abortRef.current === controller) {
        abortRef.current = null;
      }
      setIsRunning(false);
    }
  };

  const handleCancel = () => {
    if (abortRef.current) {
      abortRef.current.abort("Cancelled by user");
    }
    cancelAiNotesForRecording(recordingId);
  };

  const handleCopyMarkdown = async () => {
    const md =
      aiRecord?.multimodalNotes?.markdownNotes ||
      aiRecord?.automaticNotes?.markdownNotes ||
      aiRecord?.summary?.overview ||
      "";
    if (!md) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(md);
        setRunNotice("Copied Markdown notes to clipboard.");
        return;
      }
    } catch {
      /* fallback below */
    }
    const dlUrl = URL.createObjectURL(new Blob([md], { type: "text/markdown" }));
    const a = document.createElement("a");
    a.href = dlUrl;
    a.download = `focusrecorder-notes-${recordingId}.md`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(dlUrl), 10000);
    setRunNotice("Downloaded Markdown notes.");
  };

  const handleClearNotes = async () => {
    if (!aiRecord || isRunning) return;
    try {
      await deleteAiNotes(recordingId);
      setAiRecord(null);
      setRunError(null);
      setRunNotice("Cleared saved AI notes for this recording.");
    } catch (err) {
      setRunError(err?.message || "Failed clearing saved AI notes.");
    }
  };

  // Remap items against current editor clips so trimmed/split edits reflect live
  const mappedMultimodalItems = useMemo(() => {
    const items = aiRecord?.multimodalNotes?.items || [];
    return mapMultimodalItemsToEditedTimeline(items, clips);
  }, [aiRecord, clips]);

  const mappedTranscriptChunks = useMemo(() => {
    const chunks = aiRecord?.asr?.chunks || [];
    return mapTranscriptToEditedTimeline(chunks, clips);
  }, [aiRecord, clips]);

  const mappedOcrSegments = useMemo(() => {
    const segs = aiRecord?.ocr?.segments || [];
    return mapMultimodalItemsToEditedTimeline(
      segs.map((s, idx) => ({ id: s.id || `ocr-${idx}`, ...s })),
      clips
    );
  }, [aiRecord, clips]);

  const summaryBullets = useMemo(() => {
    const raw = aiRecord?.summary?.bullets || [];
    return mapMultimodalItemsToEditedTimeline(raw, clips);
  }, [aiRecord, clips]);

  const automaticTopics =
    aiRecord?.automaticNotes?.topics || aiRecord?.automaticNotes?.sections || [];

  const allMultimodalTrimmed =
    mappedMultimodalItems.length > 0 &&
    mappedMultimodalItems.every((item) => item.status === "trimmed");

  const isCurrentItem = (item) =>
    item?.status !== "trimmed" &&
    item?.editedStart != null &&
    item?.editedEnd != null &&
    currentEditedTime >= item.editedStart - 0.1 &&
    currentEditedTime <= item.editedEnd + 0.1;

  return (
    <div className="ai-panel">
      <div className="ai-panel-actions">
        {!isRunning ? (
          <>
            <button
              type="button"
              className="ai-generate-btn"
              onClick={handleGenerate}
              disabled={!sourceBlob || Boolean(blockedReason)}
            >
              {aiRecord ? "↻ Regenerate AI Notes" : "✨ Generate AI Notes"}
            </button>
            {aiRecord && (
              <div className="ai-secondary-actions">
                <button
                  type="button"
                  className="ai-secondary-btn"
                  onClick={handleCopyMarkdown}
                  title="Copy structured notes as Markdown"
                >
                  📋 Copy .md
                </button>
                <button
                  type="button"
                  className="ai-secondary-btn danger"
                  onClick={handleClearNotes}
                  title="Remove saved AI notes for this recording"
                >
                  🗑️ Clear
                </button>
              </div>
            )}
          </>
        ) : (
          <button type="button" className="ai-cancel-btn" onClick={handleCancel}>
            ✕ Cancel AI Processing
          </button>
        )}
      </div>

      {blockedReason && <div className="ai-status-banner warn">{blockedReason}</div>}

      {isRunning && (
        <div className="ai-progress-box">
          <div className="ai-step-pills" aria-label="Pipeline stages">
            {PIPELINE_STEPS.map((st) => {
              const state = resolveStepStatus(st.id, progress.stage);
              return (
                <span key={st.id} className={`ai-step-pill ${state}`}>
                  {state === "done" ? "✓ " : ""}
                  {st.label}
                </span>
              );
            })}
          </div>
          <div className="ai-progress-track">
            <div className="ai-progress-fill" style={{ width: `${Math.max(4, progress.pct)}%` }} />
          </div>
          <div className="ai-progress-meta">
            <span>{progress.detail || "Processing locally…"}</span>
            <span>{progress.pct}%</span>
          </div>
        </div>
      )}

      {runError && (
        <div className="ai-status-banner error">
          <span>{runError}</span>
          {!blockedReason && !isRunning && (
            <button type="button" className="ai-inline-retry" onClick={handleGenerate}>
              Retry
            </button>
          )}
        </div>
      )}

      {runNotice && !isRunning && <div className="ai-status-banner info">{runNotice}</div>}

      {loadingDb ? (
        <div className="panel-placeholder">
          <p>Loading saved AI notes…</p>
        </div>
      ) : !aiRecord ? (
        <div className="panel-placeholder">
          <span>🧠</span>
          <p>
            Generate local English transcription, OCR screen capture, extractive summary, and
            timestamp-aligned notes — 100% offline in your browser.
          </p>
        </div>
      ) : (
        <>
          <div className="ai-subtabs" role="tablist" aria-label="AI Notes views">
            {[
              { id: "multimodal", label: "Multimodal" },
              { id: "notes", label: "Notes" },
              { id: "summary", label: "Summary" },
              { id: "raw", label: "Transcript & OCR" },
            ].map((t) => (
              <button
                key={t.id}
                type="button"
                role="tab"
                aria-selected={activeTab === t.id}
                className={`ai-subtab ${activeTab === t.id ? "active" : ""}`}
                onClick={() => setActiveTab(t.id)}
              >
                {t.label}
              </button>
            ))}
          </div>

          <div className="ai-scroll-body">
            {activeTab === "multimodal" && (
              <div className="ai-section-list">
                {allMultimodalTrimmed && (
                  <div className="ai-status-banner warn">
                    All extracted items currently fall inside trimmed timeline segments.
                  </div>
                )}
                {mappedMultimodalItems.length === 0 ? (
                  <p className="ai-empty-note">
                    {aiRecord.asr?.noAudio
                      ? "No audio track or readable screen text found to align."
                      : aiRecord.asr?.silent
                        ? "Audio appears silent and no settled screen text was detected."
                        : "No speech or readable screen text detected for alignment."}
                  </p>
                ) : (
                  mappedMultimodalItems.map((item, idx) => {
                    const provKey = String(
                      item.evidenceModality || item.provenance || item.source || "combined"
                    ).toLowerCase();
                    const provLabel = PROVENANCE_LABEL[provKey] || "Combined";
                    const hasConflict = Boolean(
                      item.conflict || provKey === "combined_conflict" || item.hasConflict
                    );
                    const conflictText = item.conflict?.description || item.conflict?.summary || null;
                    const currentCls = isCurrentItem(item) ? "is-current" : "";
                    return (
                      <div
                        key={item.id || idx}
                        className={`ai-note-card ${item.status === "trimmed" ? "is-trimmed" : ""} ${currentCls}`}
                      >
                        <div className="ai-card-meta">
                          <TimestampChip item={item} clips={clips} onSeekTimestamp={onSeekTimestamp} />
                          <span className={`ai-badge prov-${provLabel.toLowerCase()}`}>{provLabel}</span>
                          {hasConflict && (
                            <span className="ai-badge conflict" title={conflictText || "Spoken vs Visual difference"}>
                              Conflict
                            </span>
                          )}
                        </div>
                        {item.heading && <div className="ai-card-heading">{item.heading}</div>}
                        {item.kind === "codeSnippets" && (item.code || item.text) ? (
                          <pre className="ai-code-block">
                            <code>{item.code || item.text}</code>
                          </pre>
                        ) : (
                          <p className="ai-card-text">{item.text || item.statement || ""}</p>
                        )}
                        {conflictText && <div className="ai-conflict-note">{conflictText}</div>}
                      </div>
                    );
                  })
                )}
              </div>
            )}

            {activeTab === "notes" && (
              <div className="ai-section-list">
                {automaticTopics.length === 0 ? (
                  <p className="ai-empty-note">No structured sections generated for this recording.</p>
                ) : (
                  automaticTopics.map((sec, sIdx) => (
                    <div key={sec.index || sec.id || sIdx} className="ai-note-card">
                      <div className="ai-card-meta">
                        <TimestampChip
                          item={{
                            start: sec.start ?? sec.timestamp?.[0] ?? 0,
                            end: sec.end ?? sec.timestamp?.[1] ?? 0,
                          }}
                          clips={clips}
                          onSeekTimestamp={onSeekTimestamp}
                        />
                        {aiRecord?.automaticNotes?.domain && (
                          <span className="ai-badge">
                            {aiRecord.automaticNotes.domain.replace("_", " ")}
                          </span>
                        )}
                      </div>
                      <div className="ai-card-heading">{sec.heading || `Topic ${sIdx + 1}`}</div>

                      {sec.definitions?.length > 0 && (
                        <div className="ai-group">
                          <span className="ai-group-label">Definitions</span>
                          <ul className="ai-bullets">
                            {sec.definitions.map((d, i) => (
                              <li key={i}>
                                {typeof d === "object" && d?.start != null && (
                                  <TimestampChip item={d} clips={clips} onSeekTimestamp={onSeekTimestamp} />
                                )}{" "}
                                {d.text || d}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {sec.keyPoints?.length > 0 && (
                        <div className="ai-group">
                          <span className="ai-group-label">Key Points</span>
                          <ul className="ai-bullets">
                            {sec.keyPoints.map((k, i) => (
                              <li key={i}>
                                {typeof k === "object" && k?.start != null && (
                                  <TimestampChip item={k} clips={clips} onSeekTimestamp={onSeekTimestamp} />
                                )}{" "}
                                {k.text || k}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {sec.examples?.length > 0 && (
                        <div className="ai-group">
                          <span className="ai-group-label">Examples</span>
                          <ul className="ai-bullets">
                            {sec.examples.map((ex, i) => (
                              <li key={i}>
                                {typeof ex === "object" && ex?.start != null && (
                                  <TimestampChip item={ex} clips={clips} onSeekTimestamp={onSeekTimestamp} />
                                )}{" "}
                                {ex.text || ex}
                              </li>
                            ))}
                          </ul>
                        </div>
                      )}

                      {sec.codeSnippets?.length > 0 && (
                        <div className="ai-group">
                          <span className="ai-group-label">Code</span>
                          {sec.codeSnippets.map((code, i) => (
                            <pre key={i} className="ai-code-block">
                              <code>{code.code || code.text || code}</code>
                            </pre>
                          ))}
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
            )}

            {activeTab === "summary" && (
              <div className="ai-section-list">
                {aiRecord.summary?.overview && (
                  <div className="ai-note-card">
                    <div className="ai-card-heading">Overview</div>
                    <p className="ai-card-text">{aiRecord.summary.overview}</p>
                  </div>
                )}
                {summaryBullets.length === 0 ? (
                  <p className="ai-empty-note">No summary bullets extracted.</p>
                ) : (
                  summaryBullets.map((b, idx) => (
                    <div
                      key={b.id || idx}
                      className={`ai-note-card ${b.status === "trimmed" ? "is-trimmed" : ""} ${isCurrentItem(b) ? "is-current" : ""}`}
                    >
                      <div className="ai-card-meta">
                        <TimestampChip item={b} clips={clips} onSeekTimestamp={onSeekTimestamp} />
                        {b.source && (
                          <span className="ai-badge">
                            {PROVENANCE_LABEL[String(b.source).toLowerCase()] || b.source}
                          </span>
                        )}
                      </div>
                      <p className="ai-card-text">{b.text}</p>
                    </div>
                  ))
                )}
              </div>
            )}

            {activeTab === "raw" && (
              <div className="ai-section-list">
                <div className="ai-group-label">
                  Speech Transcript ({mappedTranscriptChunks.length})
                  {aiRecord.asr?.noAudio && " · Audio-free media"}
                  {aiRecord.asr?.silent && " · Silent audio"}
                </div>
                {mappedTranscriptChunks.length === 0 ? (
                  <p className="ai-empty-note">No spoken English segments detected.</p>
                ) : (
                  mappedTranscriptChunks.map((ch, idx) => (
                    <div
                      key={idx}
                      className={`ai-note-card ${ch.status === "trimmed" ? "is-trimmed" : ""} ${isCurrentItem(ch) ? "is-current" : ""}`}
                    >
                      <div className="ai-card-meta">
                        <TimestampChip item={ch} clips={clips} onSeekTimestamp={onSeekTimestamp} />
                      </div>
                      <p className="ai-card-text">{ch.text}</p>
                    </div>
                  ))
                )}

                <div className="ai-group-label" style={{ marginTop: "0.75rem" }}>
                  Screen OCR ({mappedOcrSegments.length} segments ·{" "}
                  {Math.round((aiRecord.ocr?.dedupSkipRate || 0) * 100)}% static skipped)
                </div>
                {mappedOcrSegments.length === 0 ? (
                  <p className="ai-empty-note">No settled screen text detected.</p>
                ) : (
                  mappedOcrSegments.map((seg, idx) => (
                    <div
                      key={seg.id || idx}
                      className={`ai-note-card ${seg.status === "trimmed" ? "is-trimmed" : ""} ${isCurrentItem(seg) ? "is-current" : ""}`}
                    >
                      <div className="ai-card-meta">
                        <TimestampChip item={seg} clips={clips} onSeekTimestamp={onSeekTimestamp} />
                        {seg.isDarkTheme && <span className="ai-badge">Dark UI</span>}
                      </div>
                      <p className="ai-card-text" style={{ whiteSpace: "pre-line" }}>{seg.rawText || seg.text}</p>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>
        </>
      )}

      <div className="ai-panel-footer">
        100% browser-local (English) · Live transcription deferred on roadmap
      </div>
    </div>
  );
}
