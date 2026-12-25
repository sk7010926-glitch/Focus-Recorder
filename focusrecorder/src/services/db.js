/**
 * db.js — IndexedDB service for FocusRecorder
 *
 * Schema v2:
 *  - "recordings": video blobs and metadata keyed by auto-incremented id
 *  - "ai_notes":   browser-local transcription, OCR, summary, automatic notes,
 *                  and multimodal notes keyed by recordingId (stored separately
 *                  so AI updates never re-serialize large video Blobs)
 */

export const DB_NAME = "focusrecorder";
export const STORE = "recordings";
export const AI_NOTES_STORE = "ai_notes";
export const VERSION = 2;

export function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, VERSION);

    req.onupgradeneeded = (e) => {
      const db = e.target.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "id", autoIncrement: true });
      }
      if (!db.objectStoreNames.contains(AI_NOTES_STORE)) {
        db.createObjectStore(AI_NOTES_STORE, { keyPath: "recordingId" });
      }
    };

    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror = (e) => reject(e.target.error);
  });
}

/** Save a recording blob and metadata. Returns the new record id. */
export async function saveRecording({ title, blob, duration, date, size, tag }) {
  const db = await openDB();
  const tx = db.transaction(STORE, "readwrite");
  const store = tx.objectStore(STORE);
  return new Promise((resolve, reject) => {
    const req = store.add({ title, blob, duration, date, size, tag });
    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror = (e) => reject(e.target.error);
  });
}

/** Fetch all recordings (newest first). */
export async function getAllRecordings() {
  const db = await openDB();
  const store = db.transaction(STORE, "readonly").objectStore(STORE);
  return new Promise((resolve, reject) => {
    const req = store.getAll();
    req.onsuccess = (e) => resolve([...e.target.result].reverse());
    req.onerror = (e) => reject(e.target.error);
  });
}

/** Delete a recording by id and cascade-delete any associated AI notes. */
export async function deleteRecording(id) {
  const db = await openDB();
  const tx = db.transaction([STORE, AI_NOTES_STORE], "readwrite");
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = (e) => reject(e.target.error || tx.error);
    tx.onabort = (e) => reject(e.target.error || tx.error || new Error("Delete transaction aborted"));
    tx.objectStore(STORE).delete(id);
    tx.objectStore(AI_NOTES_STORE).delete(id);
  });
}

/**
 * Update fields on a recording (used for rename).
 * Reads the existing record, merges the changes, then writes it back
 * so the blob and all other fields are preserved.
 */
export async function updateRecording(id, changes) {
  const db = await openDB();
  const tx = db.transaction(STORE, "readwrite");
  const store = tx.objectStore(STORE);
  return new Promise((resolve, reject) => {
    const getReq = store.get(id);
    getReq.onsuccess = (e) => {
      const existing = e.target.result;
      if (!existing) {
        reject(new Error("Record not found"));
        return;
      }
      const putReq = store.put({ ...existing, ...changes, id });
      putReq.onsuccess = () => resolve();
      putReq.onerror = (ev) => reject(ev.target.error);
    };
    getReq.onerror = (e) => reject(e.target.error);
  });
}

/** Fetch a single recording by id. */
export async function getRecording(id) {
  const db = await openDB();
  const store = db.transaction(STORE, "readonly").objectStore(STORE);
  return new Promise((resolve, reject) => {
    const req = store.get(id);
    req.onsuccess = (e) => resolve(e.target.result);
    req.onerror = (e) => reject(e.target.error);
  });
}

/** Persist AI analysis results for a recording without rewriting the video Blob. */
export async function saveAiNotes(recordingId, payload) {
  if (recordingId == null) {
    throw new Error("recordingId is required to save AI notes");
  }
  const db = await openDB();
  const tx = db.transaction(AI_NOTES_STORE, "readwrite");
  const store = tx.objectStore(AI_NOTES_STORE);
  const record = {
    ...payload,
    recordingId,
    updatedAt: new Date().toISOString(),
  };
  return new Promise((resolve, reject) => {
    const req = store.put(record);
    req.onsuccess = () => resolve(record);
    req.onerror = (e) => reject(e.target.error);
  });
}

/** Fetch stored AI notes for a recording id (returns null if absent). */
export async function getAiNotes(recordingId) {
  if (recordingId == null) return null;
  const db = await openDB();
  const store = db.transaction(AI_NOTES_STORE, "readonly").objectStore(AI_NOTES_STORE);
  return new Promise((resolve, reject) => {
    const req = store.get(recordingId);
    req.onsuccess = (e) => resolve(e.target.result || null);
    req.onerror = (e) => reject(e.target.error);
  });
}

/** Delete stored AI notes for a recording id. */
export async function deleteAiNotes(recordingId) {
  if (recordingId == null) return;
  const db = await openDB();
  const tx = db.transaction(AI_NOTES_STORE, "readwrite");
  const store = tx.objectStore(AI_NOTES_STORE);
  return new Promise((resolve, reject) => {
    const req = store.delete(recordingId);
    req.onsuccess = () => resolve();
    req.onerror = (e) => reject(e.target.error);
  });
}

/** Fetch all AI notes entries (keyed objects). */
export async function getAllAiNotes() {
  const db = await openDB();
  const store = db.transaction(AI_NOTES_STORE, "readonly").objectStore(AI_NOTES_STORE);
  return new Promise((resolve, reject) => {
    const req = store.getAll();
    req.onsuccess = (e) => resolve(e.target.result || []);
    req.onerror = (e) => reject(e.target.error);
  });
}
