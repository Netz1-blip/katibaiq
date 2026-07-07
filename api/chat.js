// api/chat.js
// Vercel serverless endpoint — CommonJS, matching package.json's "type": "commonjs".
//
// IMPORTANT CONTEXT (confirmed by reading the real lib files, not assumed):
//   - retrieve() never throws — its own try/catch always resolves to
//     { tier: "error", ... } on failure.
//   - generateResponse() never throws — its own outer try/catch always
//     resolves to a string, even on fatal failure.
//   - Neither retrieval.js nor buildPrompt.js nor generateResponse.js
//     validates the SHAPE of `conversationHistory` — buildMessages() in
//     generateResponse.js pushes { role: turn.role, content: turn.content }
//     directly into the Groq messages array. That means THIS FILE is the
//     only layer that stands between a raw HTTP request and Groq's
//     messages array. All shape/role/length validation below exists
//     because nothing downstream does it.
//   - retrieve() silently truncates questions over 500 chars for search,
//     but generateResponse() sends the ORIGINAL untruncated question to
//     Groq. Rejecting overlong questions here (rather than letting them
//     truncate silently) avoids that mismatch entirely.

const { generateResponse } = require('../lib/generateResponse');

// ─── Config — keep in sync with the lib files ─────────────────────────
const MAX_MESSAGE_LENGTH = 500;        // must match retrieval.js MAX_QUESTION_LENGTH
const MAX_HISTORY_TURNS = 6;           // must match generateResponse.js CONVERSATION_HISTORY_LIMIT
// generateResponse.js sets MAX_TOKENS = 800 for Groq completions. English
// text runs ~4-6 characters per token, so a full-length answer can land
// anywhere up to ~4800 characters. This cap MUST stay comfortably above
// that ceiling — a previous version of this file set it to 2000, which
// would have silently rejected the very next follow-up question any time
// a prior answer ran long. Set generously above the real ceiling instead
// of tight against it, and TRUNCATE rather than reject when a client-sent
// history entry exceeds it (see sanitization below) so an oversized entry
// degrades gracefully instead of failing the whole request.
const MAX_HISTORY_CONTENT_LENGTH = 6000;
const ALLOWED_ROLES = new Set(['user', 'assistant']);

// ─── Cold-start environment sanity check ───────────────────────────
// retrieve() and generateResponse() both already fail gracefully when a
// key is missing (they resolve to a clean error string rather than
// throwing), which is good for the user but bad for you: every request
// would quietly degrade to "something went wrong" with nothing in the
// logs pointing at the actual cause. This runs once per cold start and
// logs loudly if something's missing, so a misconfigured deploy is
// obvious in Vercel's function logs instead of discovered via reports of
// "the bot seems broken."
const REQUIRED_ENV_VARS = ['HF_TOKEN', 'PINECONE_API_KEY', 'GROQ_API_KEY'];
function checkEnvVarsOnColdStart() {
  const missing = REQUIRED_ENV_VARS.filter((key) => !process.env[key]);
  if (missing.length > 0) {
    console.error(
      `[KatibaIQ api/chat] COLD START WARNING — missing environment variable(s): ${missing.join(', ')}. ` +
      'Every request will silently degrade to a generic error until these are set in Vercel → Project → Settings → Environment Variables.'
    );
  }
  return missing;
}
const missingEnvVars = checkEnvVarsOnColdStart();

// ─── Rate limiting ──────────────────────────────────────────────────
// Best-effort, in-memory, per-Lambda-instance. This is NOT a durable rate
// limiter — Vercel spins up multiple concurrent instances and recycles
// them, so a determined abuser can exceed these numbers by hitting
// different cold instances. It DOES catch casual abuse and accidental
// retry loops for free, which is the right tradeoff for a solo/beta
// project. If KatibaIQ gets real traffic, replace this with Upstash
// Redis or Vercel KV so limits are shared across instances.
const RATE_LIMIT_WINDOW_MS = 5 * 60 * 1000; // 5 minutes
const RATE_LIMIT_MAX_REQUESTS = 20;
const rateLimitStore = new Map(); // ip -> { count, windowStart }

function checkRateLimit(ip) {
  const now = Date.now();
  const entry = rateLimitStore.get(ip);

  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW_MS) {
    rateLimitStore.set(ip, { count: 1, windowStart: now });
    return { allowed: true };
  }

  if (entry.count >= RATE_LIMIT_MAX_REQUESTS) {
    const retryAfterMs = RATE_LIMIT_WINDOW_MS - (now - entry.windowStart);
    return { allowed: false, retryAfterSeconds: Math.ceil(retryAfterMs / 1000) };
  }

  entry.count += 1;
  return { allowed: true };
}

// Occasionally sweep stale entries so the Map doesn't grow unbounded
// across a long-lived warm Lambda instance.
let requestsSinceSweep = 0;
function sweepRateLimitStore() {
  requestsSinceSweep += 1;
  if (requestsSinceSweep < 200) return;
  requestsSinceSweep = 0;
  const now = Date.now();
  for (const [ip, entry] of rateLimitStore.entries()) {
    if (now - entry.windowStart > RATE_LIMIT_WINDOW_MS) rateLimitStore.delete(ip);
  }
}

function getClientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded) return forwarded.split(',')[0].trim();
  return req.socket?.remoteAddress || 'unknown';
}

// ─── Body parsing ───────────────────────────────────────────────────
// Vercel's Node runtime auto-parses JSON bodies into req.body when
// Content-Type is application/json. This guards the cases where that
// didn't happen (missing/wrong header, or body arrived as a raw string).
function parseBody(req) {
  if (req.body && typeof req.body === 'object') return req.body;
  if (typeof req.body === 'string' && req.body.trim()) {
    try {
      return JSON.parse(req.body);
    } catch {
      return null;
    }
  }
  return null;
}

// ─── Validation ─────────────────────────────────────────────────────
// Returns { valid: true, message, conversationHistory } or { valid: false, error }
function validateRequest(body) {
  if (!body || typeof body !== 'object') {
    return { valid: false, error: 'Request body must be valid JSON.' };
  }

  const { message, conversationHistory } = body;

  if (typeof message !== 'string' || message.trim().length === 0) {
    return { valid: false, error: 'Request body must include a non-empty "message" string.' };
  }

  const trimmedMessage = message.trim();
  if (trimmedMessage.length > MAX_MESSAGE_LENGTH) {
    return {
      valid: false,
      error: `Message is too long (${trimmedMessage.length} characters). Please keep questions under ${MAX_MESSAGE_LENGTH} characters — ask about one provision at a time for the most accurate answer.`,
    };
  }

  let history = conversationHistory;
  if (history === undefined) history = [];
  if (!Array.isArray(history)) {
    return { valid: false, error: '"conversationHistory" must be an array.' };
  }

  // Cap to the last MAX_HISTORY_TURNS entries before validating contents —
  // generateResponse.js does its own slice too, but validating everything
  // the client sent (even the part that would get sliced off) wastes
  // cycles on payloads that are already suspiciously large.
  const recentHistory = history.slice(-MAX_HISTORY_TURNS);

  const sanitizedHistory = [];
  for (const turn of recentHistory) {
    if (!turn || typeof turn !== 'object') {
      return { valid: false, error: 'Each conversationHistory entry must be an object with "role" and "content".' };
    }
    if (!ALLOWED_ROLES.has(turn.role)) {
      return { valid: false, error: `Invalid conversationHistory role: "${turn.role}". Only "user" and "assistant" are allowed.` };
    }
    if (typeof turn.content !== 'string' || turn.content.length === 0) {
      return { valid: false, error: 'Each conversationHistory entry must have non-empty string "content".' };
    }
    // Truncate rather than reject: an oversized entry here is far more
    // likely to be a genuinely long prior answer than an attack (the
    // role/shape checks above already close off the injection angles).
    // Failing the whole request over one long-but-legitimate history
    // entry would break the conversation for no security benefit.
    const safeContent = turn.content.length > MAX_HISTORY_CONTENT_LENGTH
      ? turn.content.slice(0, MAX_HISTORY_CONTENT_LENGTH)
      : turn.content;
    // Rebuild the object explicitly — never forward unknown fields
    // (e.g. a "name" or "function_call" field a client could try to smuggle
    // through to the Groq messages array) past this boundary.
    sanitizedHistory.push({ role: turn.role, content: safeContent });
  }

  return { valid: true, message: trimmedMessage, conversationHistory: sanitizedHistory };
}

// ─── Handler ────────────────────────────────────────────────────────
module.exports = async function handler(req, res) {
  const allowedOrigin = process.env.ALLOWED_ORIGIN || '*';
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  res.setHeader('Vary', 'Origin');

  if (req.method === 'OPTIONS') {
    res.status(204).end();
    return;
  }

  // Lightweight health check for uptime monitors — deliberately makes no
  // calls to HF/Pinecone/Groq (those cost money and add latency), so this
  // only confirms the function is deployed and which env vars are present.
  // It does NOT confirm those keys are valid or that the external services
  // are reachable — that would require a real retrieval, which defeats the
  // purpose of a cheap health check. Exempt from rate limiting since
  // monitors typically poll every 30-60s from a fixed IP.
  if (req.method === 'GET') {
    res.status(missingEnvVars.length === 0 ? 200 : 503).json({
      status: missingEnvVars.length === 0 ? 'ok' : 'misconfigured',
      missingEnvVars: missingEnvVars.length > 0 ? missingEnvVars : undefined,
      timestamp: new Date().toISOString(),
    });
    return;
  }

  if (req.method !== 'POST') {
    res.status(405).json({ error: 'Method not allowed. Use POST.' });
    return;
  }

  const ip = getClientIp(req);
  sweepRateLimitStore();
  const rateLimit = checkRateLimit(ip);
  if (!rateLimit.allowed) {
    res.setHeader('Retry-After', String(rateLimit.retryAfterSeconds));
    res.status(429).json({
      error: `Too many requests. Please wait ${rateLimit.retryAfterSeconds} seconds before trying again.`,
    });
    return;
  }

  const body = parseBody(req);
  const validation = validateRequest(body);
  if (!validation.valid) {
    res.status(400).json({ error: validation.error });
    return;
  }

  const { message, conversationHistory } = validation;

  // Streaming response — plain text, chunked transfer. Headers only get
  // set here, after validation, so a bad request cleanly returns JSON
  // instead of a half-open stream.
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Transfer-Encoding', 'chunked');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('X-Accel-Buffering', 'no'); // hint for proxies that buffer by default

  // Track disconnects. We can't cancel the in-flight Groq call from here —
  // generateResponse() doesn't accept an AbortSignal — so generation still
  // runs (and still costs tokens) to completion server-side. This just
  // stops us from writing to a socket that's gone, which would otherwise
  // throw and spam the logs.
  let clientGone = false;
  req.on('close', () => {
    if (!res.writableEnded) clientGone = true;
  });

  const requestStart = Date.now();

  try {
    await generateResponse(message, conversationHistory, (token) => {
      if (clientGone) return;
      res.write(token);
    });
  } catch (err) {
    // generateResponse() is documented to never throw, so reaching this
    // block means something failed outside its boundary — most likely
    // res.write() itself throwing on a half-closed socket. Logged for
    // visibility; nothing more we can do once the stream is broken.
    console.error('[KatibaIQ api/chat] unexpected error:', err.message);
    if (!clientGone) {
      if (!res.headersSent) res.status(500);
      try {
        res.write('\n\n_Something went wrong generating this response. Please try again._');
      } catch {
        // socket already dead — nothing to do
      }
    }
  } finally {
    console.log(
      `[KatibaIQ api/chat] ip=${ip} chars=${message.length} history_turns=${conversationHistory.length} total_ms=${Date.now() - requestStart}`
    );
    if (!res.writableEnded) res.end();
  }
};