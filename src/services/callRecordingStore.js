// src/services/callRecordingStore.js
import { sanitizePhone } from './supabase';

const DB_NAME = 'afiya_voice_recordings_v1';
const DB_VERSION = 1;
const STORE_NAME = 'sessions';
const MAX_SESSIONS = 40;

function openDb() {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'sessionId' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open IndexedDB'));
  });
}

export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    if (!blob) {
      resolve(null);
      return;
    }
    const reader = new FileReader();
    reader.onloadend = () => resolve(typeof reader.result === 'string' ? reader.result : null);
    reader.onerror = () => reject(reader.error || new Error('Failed to read audio blob'));
    reader.readAsDataURL(blob);
  });
}

async function getAllSessions() {
  try {
    const db = await openDb();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => resolve(Array.isArray(req.result) ? req.result : []);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

async function putSession(record) {
  try {
    const db = await openDb();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const req = store.put(record);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });

    // Prune old sessions beyond MAX_SESSIONS
    const all = await getAllSessions();
    if (all.length > MAX_SESSIONS) {
      all.sort((a, b) => new Date(a.updatedAt || 0) - new Date(b.updatedAt || 0));
      const toRemove = all.slice(0, all.length - MAX_SESSIONS);
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      for (const item of toRemove) {
        store.delete(item.sessionId);
      }
    }
  } catch {
    // Non-fatal if browser storage is restricted
  }
}

export async function saveCallTurn({
  sessionId,
  role,
  text,
  time,
  audioBlob = null,
  audioDataUrl = null,
  phone = null,
  customer = null,
}) {
  if (!sessionId) return;
  let dataUrl = audioDataUrl || null;
  if (!dataUrl && audioBlob) {
    try {
      dataUrl = await blobToDataUrl(audioBlob);
    } catch {
      dataUrl = null;
    }
  }

  const all = await getAllSessions();
  const existing = all.find((s) => s.sessionId === sessionId) || {
    sessionId,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    phone: phone ? sanitizePhone(phone) : null,
    customer: customer || null,
    taskId: null,
    turns: [],
  };

  if (phone) existing.phone = sanitizePhone(phone);
  if (customer) existing.customer = customer;
  existing.updatedAt = new Date().toISOString();
  existing.turns.push({
    role,
    text: text || '',
    time: time || '',
    audioDataUrl: dataUrl,
    createdAt: new Date().toISOString(),
  });

  if (existing.turns.length > 50) {
    existing.turns = existing.turns.slice(-50);
  }

  await putSession(existing);
}

export async function updateLastUserTurnText(sessionId, text) {
  if (!sessionId || !text) return;
  const all = await getAllSessions();
  const existing = all.find((s) => s.sessionId === sessionId);
  if (!existing || !Array.isArray(existing.turns)) return;

  for (let i = existing.turns.length - 1; i >= 0; i--) {
    if (existing.turns[i].role === 'user') {
      existing.turns[i].text = text;
      existing.updatedAt = new Date().toISOString();
      await putSession(existing);
      break;
    }
  }
}

export async function linkCallRecording({ sessionId, phone, customer, taskId }) {
  if (!sessionId) return;
  const all = await getAllSessions();
  const existing = all.find((s) => s.sessionId === sessionId);
  if (existing) {
    if (phone) existing.phone = sanitizePhone(phone);
    if (customer) existing.customer = customer;
    if (taskId) existing.taskId = String(taskId);
    existing.updatedAt = new Date().toISOString();
    await putSession(existing);
  }

  try {
    await fetch(`/api/recordings/${encodeURIComponent(sessionId)}/link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ phone: phone ? sanitizePhone(phone) : undefined, customer }),
    });
  } catch {
    // Proxy optional
  }
}

export async function findCallRecording({ taskId, sessionId, phone, createdAt } = {}) {
  const cleanPhone = phone ? sanitizePhone(phone) : '';
  const all = await getAllSessions();

  if (all.length > 0) {
    if (sessionId) {
      const bySession = all.find((s) => s.sessionId === sessionId && s.turns?.length > 0);
      if (bySession) return bySession;
    }
    if (taskId) {
      const byTask = all.find((s) => s.taskId === String(taskId) && s.turns?.length > 0);
      if (byTask) return byTask;
    }
    if (cleanPhone && cleanPhone !== '—') {
      const byPhone = all
        .filter((s) => s.phone && sanitizePhone(s.phone) === cleanPhone && s.turns?.length > 0)
        .sort((a, b) => new Date(b.updatedAt || 0) - new Date(a.updatedAt || 0));
      if (byPhone[0]) return byPhone[0];
    }
    if (createdAt) {
      const targetMs = new Date(createdAt).getTime();
      if (!Number.isNaN(targetMs)) {
        const nearby = all
          .filter((s) => s.turns?.length > 0)
          .map((s) => ({
            session: s,
            diff: Math.abs(new Date(s.updatedAt || s.createdAt || 0).getTime() - targetMs),
          }))
          .filter((item) => item.diff <= 15 * 60 * 1000)
          .sort((a, b) => a.diff - b.diff);
        if (nearby[0]) return nearby[0].session;
      }
    }
  }

  // Fallback to proxy in-memory store if available
  try {
    if (sessionId) {
      const r = await fetch(`/api/recordings/${encodeURIComponent(sessionId)}`);
      if (r.ok) return await r.json();
    }
    if (cleanPhone && cleanPhone !== '—') {
      const r = await fetch(`/api/recordings?phone=${encodeURIComponent(cleanPhone)}`);
      if (r.ok) {
        const list = await r.json();
        if (Array.isArray(list) && list.length > 0) {
          return list[list.length - 1];
        }
      }
    }
  } catch {
    // Proxy might not be running in static preview
  }

  return null;
}
