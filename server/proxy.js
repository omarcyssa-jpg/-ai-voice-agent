import express from 'express';
import cors from 'cors';
import multer from 'multer';
import path from 'path';
import { fileURLToPath } from 'url';
import dotenv from 'dotenv';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

dotenv.config({ path: path.resolve(__dirname, '.env') });
dotenv.config({ path: path.resolve(__dirname, '..', '.env') });

const app = express();
const PORT = Number(process.env.PROXY_PORT) || 3001;

const N8N_WEBHOOK_URL = (
  process.env.N8N_WEBHOOK_URL || 'http://localhost:5678/webhook/voice-agent'
).trim();
const N8N_API_KEY = (process.env.N8N_API_KEY || '').trim();
const N8N_AUTH_HEADER = (process.env.N8N_AUTH_HEADER || '').trim();

const ALLOWED_ORIGINS = new Set(
  (
    process.env.ALLOWED_ORIGINS ||
    'http://localhost:3000,http://127.0.0.1:3000,http://localhost:4173,http://127.0.0.1:4173,http://localhost:5173,http://127.0.0.1:5173'
  )
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean)
);

app.use(
  cors({
    origin(origin, callback) {
      if (!origin || ALLOWED_ORIGINS.has(origin)) {
        callback(null, true);
      } else {
        callback(new Error(`Origin ${origin} not allowed by CORS`));
      }
    },
  })
);
app.use(express.json({ limit: '5mb' }));

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 25 * 1024 * 1024 }, // 25 MB
});

const MAX_STORED_SESSIONS = 50;
const sessionRecordings = new Map();

function getOrCreateSession(sessionId) {
  const key = String(sessionId || 'default').slice(0, 120);
  if (!sessionRecordings.has(key)) {
    if (sessionRecordings.size >= MAX_STORED_SESSIONS) {
      const oldestKey = sessionRecordings.keys().next().value;
      if (oldestKey) sessionRecordings.delete(oldestKey);
    }
    sessionRecordings.set(key, {
      sessionId: key,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      phone: null,
      customer: null,
      turns: [],
    });
  }
  const entry = sessionRecordings.get(key);
  entry.updatedAt = new Date().toISOString();
  return entry;
}

function buildUpstreamHeaders() {
  if (!N8N_API_KEY) return {};
  if (N8N_AUTH_HEADER) {
    return { [N8N_AUTH_HEADER]: N8N_API_KEY };
  }
  return {
    Authorization: N8N_API_KEY,
  };
}

app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    port: PORT,
    n8nWebhookUrl: N8N_WEBHOOK_URL,
    apiKeyLoaded: Boolean(N8N_API_KEY),
    authHeaderConfigured: N8N_AUTH_HEADER || 'Authorization (default)',
    sessionsStored: sessionRecordings.size,
  });
});

app.get('/api/recordings/:sessionId', (req, res) => {
  const entry = sessionRecordings.get(req.params.sessionId);
  if (!entry) {
    return res.status(404).json({ error: 'not_found', message: 'No recording found for session' });
  }
  return res.json(entry);
});

app.post('/api/recordings/:sessionId/link', (req, res) => {
  const entry = sessionRecordings.get(req.params.sessionId);
  if (!entry) {
    return res.status(404).json({ error: 'not_found', message: 'No recording found for session' });
  }
  if (req.body?.phone) entry.phone = String(req.body.phone);
  if (req.body?.customer) entry.customer = String(req.body.customer);
  entry.updatedAt = new Date().toISOString();
  return res.json({ ok: true, sessionId: entry.sessionId });
});

app.get('/api/recordings', (req, res) => {
  const phone = req.query.phone ? String(req.query.phone).trim() : '';
  const all = Array.from(sessionRecordings.values());
  if (phone) {
    const matched = all.filter((s) => s.phone && s.phone === phone);
    return res.json(matched);
  }
  return res.json(
    all.map((s) => ({
      sessionId: s.sessionId,
      phone: s.phone,
      customer: s.customer,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      turnCount: s.turns.length,
    }))
  );
});

app.post('/api/voice', upload.any(), async (req, res) => {
  if (!N8N_API_KEY) {
    return res.status(500).json({
      error: 'missing_api_key',
      message: 'N8N_API_KEY is missing in server/.env. Backend proxy cannot authenticate with n8n.',
    });
  }

  try {
    const formData = new FormData();
    const primaryFile = (req.files || []).find((f) => f.fieldname === 'data') || (req.files || [])[0];

    for (const file of req.files || []) {
      const blob = new Blob([file.buffer], { type: file.mimetype || 'audio/webm' });
      formData.append(file.fieldname, blob, file.originalname || 'speech.webm');
    }
    for (const [key, value] of Object.entries(req.body || {})) {
      if (Array.isArray(value)) {
        for (const item of value) formData.append(key, String(item));
      } else if (value !== undefined && value !== null) {
        formData.append(key, String(value));
      }
    }

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 90000);

    const upstream = await fetch(N8N_WEBHOOK_URL, {
      method: 'POST',
      headers: buildUpstreamHeaders(),
      body: formData,
      signal: controller.signal,
    }).finally(() => clearTimeout(timer));

    const rawText = await upstream.text();
    const contentType = upstream.headers.get('content-type') || 'application/json';

    let parsed = null;
    try {
      parsed = rawText ? JSON.parse(rawText) : null;
    } catch {
      parsed = null;
    }

    if (!upstream.ok) {
      const upstreamMsg =
        parsed?.message ||
        parsed?.error ||
        (rawText ? rawText.slice(0, 300) : upstream.statusText || `HTTP ${upstream.status}`);

      console.error(`Upstream n8n error (${upstream.status}):`, upstreamMsg);
      return res.status(upstream.status).json({
        error: upstream.status === 401 || upstream.status === 403 ? 'n8n_auth_failed' : 'n8n_upstream_error',
        status: upstream.status,
        message: upstreamMsg,
      });
    }

    const sessionId = req.body?.sessionId;
    if (sessionId) {
      const session = getOrCreateSession(sessionId);
      const nowTime = new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });

      if (primaryFile?.buffer?.length) {
        const mime = primaryFile.mimetype || 'audio/webm';
        session.turns.push({
          role: 'user',
          text: parsed?.userText || parsed?.userTranscript || parsed?.text || '',
          time: nowTime,
          audioDataUrl: `data:${mime};base64,${primaryFile.buffer.toString('base64')}`,
        });
      }

      if (parsed && (parsed.replyText || parsed.audio)) {
        session.turns.push({
          role: 'assistant',
          text: parsed.replyText || '',
          time: nowTime,
          audioDataUrl: parsed.audio || null,
        });
      }

      if (parsed?.task?.phone) session.phone = String(parsed.task.phone);
      if (parsed?.task?.customer_name) session.customer = String(parsed.task.customer_name);

      // Cap turns per session to avoid unbounded memory growth
      if (session.turns.length > 40) {
        session.turns = session.turns.slice(-40);
      }
    }

    res.status(upstream.status);
    res.set('Content-Type', contentType);
    return res.send(rawText);
  } catch (err) {
    const isTimeout = err?.name === 'AbortError';
    const causeCode = err?.cause?.code || err?.code || '';
    const detail = isTimeout
      ? 'Timed out waiting for n8n workflow response (90s)'
      : causeCode === 'ECONNREFUSED'
        ? `Cannot reach n8n webhook at ${N8N_WEBHOOK_URL} (connection refused — ensure n8n is running and workflow is active)`
        : err?.message || 'Unknown proxy error';

    console.error('Proxy error:', detail);
    return res.status(isTimeout ? 504 : 502).json({
      error: isTimeout ? 'upstream_timeout' : 'upstream_failed',
      code: causeCode || undefined,
      message: detail,
    });
  }
});

app.use((err, _req, res, _next) => {
  console.error('Proxy middleware error:', err?.message || err);
  return res.status(err?.status || 400).json({
    error: 'proxy_request_error',
    message: err?.message || 'Invalid request',
  });
});

app.listen(PORT, () => {
  console.log(`✅ Voice proxy running on http://localhost:${PORT}`);
  console.log(`   → forwarding to ${N8N_WEBHOOK_URL}`);
  console.log(`   → API key ${N8N_API_KEY ? 'loaded' : 'MISSING'}`);
  console.log(`   → Auth header: ${N8N_AUTH_HEADER || 'Authorization (with Bearer prefix)'}`);
});