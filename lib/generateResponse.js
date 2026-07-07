const { detectSmallTalk, getSmallTalkResponse, buildSmallTalkSystemPrompt } = require("./smallTalk");
const Groq = require("groq-sdk");
const fs = require("fs");
const path = require("path");
const { retrieve } = require("./retrieval");
const { buildPrompt } = require("./buildPrompt");

// ─── Load .env.local for local development/testing ───────────
// On Vercel, env vars are injected automatically — this only
// activates locally when .env.local exists on disk.
function loadEnvIfLocal() {
  const envPath = path.join(__dirname, "..", ".env.local");
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf-8").split("\n");
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i === -1) continue;
    const key = t.substring(0, i).trim();
    const val = t.substring(i + 1).trim();
    if (key && val && !process.env[key]) process.env[key] = val;
  }
}
loadEnvIfLocal();

// ─── CONFIG — all match locked master context constants ───────
const GROQ_MODEL = "llama-3.3-70b-versatile";
const TEMPERATURE = 0.1;
const MAX_TOKENS = 800;
const GROQ_TIMEOUT_MS = 30000; // 30 seconds — fail fast, dont hang

// ─── Small-talk-specific Groq config ───────────────────────────
// Separate from the main constitutional call on purpose: higher
// temperature (warmth matters more than precision here), far fewer
// tokens (a greeting reply should never run long), and a much shorter
// timeout — if Groq is slow right now, small talk should fall back to
// the canned string almost immediately rather than making someone wait
// 30s just to hear "hi" back.
const SMALL_TALK_TEMPERATURE = 0.6;
const SMALL_TALK_MAX_TOKENS = 80;
const SMALL_TALK_TIMEOUT_MS = 6000;

let groqClient = null;

function getGroqClient() {
  if (!groqClient) {
    if (!process.env.GROQ_API_KEY) throw new Error("GROQ_API_KEY not found in environment");
    groqClient = new Groq({ apiKey: process.env.GROQ_API_KEY });
  }
  return groqClient;
}

// ─── Build the full messages array including conversation history ─
// This is what actually makes Stage 5s CONVERSATION CONTINUITY
// rule work — without passing prior messages, Groq has no memory
// of what was said before, making follow-up questions impossible.
function buildMessages(systemPrompt, question, conversationHistory = []) {
  const messages = [{ role: "system", content: systemPrompt }];
  // Add prior turns (max last 6 messages — 3 user + 3 assistant)
  // to avoid bloating the context window on long conversations
  const recentHistory = conversationHistory.slice(-6);
  for (const turn of recentHistory) {
    if (turn.role && turn.content) {
      messages.push({ role: turn.role, content: turn.content });
    }
  }
  // Current user question always goes last
  messages.push({ role: "user", content: question });
  return messages;
}

// ─── Timeout wrapper for any async operation ─────────────────
function withTimeout(promise, ms) {
  const timeout = new Promise((_, reject) =>
    setTimeout(() => reject(new Error("Request timed out after " + ms + "ms")), ms)
  );
  return Promise.race([promise, timeout]);
}

// ─── Small talk: real Groq call, canned string as fallback ────────
// detectSmallTalk() already did the (free, instant) routing decision.
// This generates the actual reply naturally instead of from a fixed
// string, so "who a u", "niaje", or any phrasing nobody thought to list
// gets a sensible response with zero word-list maintenance. If Groq
// itself fails or times out, falls back to the canned string from
// smallTalk.js — small talk should never be the thing that breaks.
async function generateSmallTalkResponse(question, smallTalkType, onToken, startTime) {
  const fallback = () => {
    const response = getSmallTalkResponse(question, smallTalkType);
    return simulateStream(response, onToken);
  };

  let groq;
  try {
    groq = getGroqClient();
  } catch (err) {
    console.warn("[KatibaIQ] Small talk: Groq unavailable (" + err.message + "), using fallback");
    const response = await fallback();
    console.log("[KatibaIQ] Small talk (fallback, no Groq client) | type: " + smallTalkType +
      " | time_ms: " + (Date.now() - startTime));
    return response;
  }

  const messages = [
    { role: "system", content: buildSmallTalkSystemPrompt() },
    { role: "user", content: question },
  ];

  try {
    if (onToken) {
      const stream = await withTimeout(
        groq.chat.completions.create({
          model: GROQ_MODEL,
          temperature: SMALL_TALK_TEMPERATURE,
          max_tokens: SMALL_TALK_MAX_TOKENS,
          stream: true,
          messages,
        }),
        SMALL_TALK_TIMEOUT_MS
      );

      let fullResponse = "";
      for await (const chunk of stream) {
        const token = chunk.choices[0]?.delta?.content || "";
        if (token) {
          fullResponse += token;
          onToken(token);
        }
      }

      console.log("[KatibaIQ] Small talk (Groq) | type: " + smallTalkType +
        " | time_ms: " + (Date.now() - startTime));
      return fullResponse;
    }

    const completion = await withTimeout(
      groq.chat.completions.create({
        model: GROQ_MODEL,
        temperature: SMALL_TALK_TEMPERATURE,
        max_tokens: SMALL_TALK_MAX_TOKENS,
        stream: false,
        messages,
      }),
      SMALL_TALK_TIMEOUT_MS
    );
    const response = completion.choices[0]?.message?.content || getSmallTalkResponse(question, smallTalkType);
    console.log("[KatibaIQ] Small talk (Groq, no stream) | type: " + smallTalkType +
      " | time_ms: " + (Date.now() - startTime));
    return response;

  } catch (err) {
    console.warn("[KatibaIQ] Small talk: Groq call failed (" + err.message + "), using fallback");
    const response = await fallback();
    console.log("[KatibaIQ] Small talk (fallback after Groq error) | type: " + smallTalkType +
      " | time_ms: " + (Date.now() - startTime));
    return response;
  }
}

// Simulates word-by-word streaming for the canned fallback string, so the
// UI never needs to special-case "this came from a fallback, not a stream".
async function simulateStream(response, onToken) {
  const words = response.split(" ");
  if (onToken) {
    for (const word of words) {
      onToken(word + " ");
      await new Promise((r) => setTimeout(r, 10));
    }
  }
  return response;
}

// ─── Non-streaming full response ─────────────────────────────
async function generateFullResponse(groq, systemPrompt, question, conversationHistory, onToken) {
  try {
    const messages = buildMessages(systemPrompt, question, conversationHistory);
    const startTime = Date.now();

    const completion = await withTimeout(
      groq.chat.completions.create({
        model: GROQ_MODEL,
        temperature: TEMPERATURE,
        max_tokens: MAX_TOKENS,
        stream: false,
        messages,
      }),
      GROQ_TIMEOUT_MS
    );

    const response = completion.choices[0]?.message?.content ||
      "I was unable to generate a response. Please try again.";

    // Token usage logging — visibility into cost and performance
    const usage = completion.usage;
    console.log("[KatibaIQ] Groq response | model: " + GROQ_MODEL +
      " | input_tokens: " + (usage?.prompt_tokens || "?") +
      " | output_tokens: " + (usage?.completion_tokens || "?") +
      " | time_ms: " + (Date.now() - startTime));

    if (onToken) onToken(response);
    return response;

  } catch (err) {
    const errorMsg = err.message.includes("timed out")
      ? "The request took too long. Please try again in a moment."
      : "Something went wrong generating a response. Please try again.";
    console.error("[KatibaIQ] Groq full response error:", err.message);
    if (onToken) onToken(errorMsg);
    return errorMsg;
  }
}

/**
 * generateResponse() — Stage 6: LLM Generation
 *
 * Full pipeline entry point — runs small-talk check, then Stage 4 + 5 + 6.
 *
 * @param {string} question - the user typed question
 * @param {Array} conversationHistory - prior turns [{role, content}, ...]
 *   Pass [] for a fresh conversation. Max last 6 turns are used.
 * @param {Function|null} onToken - called with each streamed token.
 *   Pass null to get the full response as a return value instead.
 * @returns {Promise<string>} the complete response text
 */
async function generateResponse(question, conversationHistory = [], onToken = null) {
  const startTime = Date.now();

  try {
    // ── SMALL TALK CHECK — runs before retrieval ────────────────
    // detectSmallTalk() is fast, local, keyword-based ROUTING only —
    // deciding whether this needs a real Groq reply or a full
    // constitutional lookup. The reply itself (generateSmallTalkResponse)
    // is generated naturally by Groq, not from a fixed string, so it
    // handles phrasings no word list would ever fully cover.
    const smallTalkType = detectSmallTalk(question);
    if (smallTalkType) {
      return await generateSmallTalkResponse(question, smallTalkType, onToken, startTime);
    }

    // ── STAGE 4: Retrieve ──────────────────────────────────────
    const retrievalResult = await retrieve(question);

    // ── STAGE 5: Build prompt ──────────────────────────────────
    const promptResult = buildPrompt(retrievalResult);

    // If Stage 5 decided not to call Groq — return directly.
    // This is the deliberate safety gate: when retrieval confidence is
    // low, we do NOT call the LLM at all, so it can never invent a
    // plausible-sounding Article number for something that wasn't
    // actually found. This stays untouched — only small talk routing
    // changed, not this constitutional-accuracy safeguard.
    if (!promptResult.shouldCallGroq) {
      const words = promptResult.directResponse.split(" ");
      if (onToken) {
        for (const word of words) {
          onToken(word + " ");
          await new Promise(r => setTimeout(r, 10));
        }
      }
      console.log("[KatibaIQ] Direct response (no Groq call) | tier: " +
        retrievalResult.tier + " | time_ms: " + (Date.now() - startTime));
      return promptResult.directResponse;
    }

    // ── STAGE 6: Call Groq ─────────────────────────────────────
    const groq = getGroqClient();
    const messages = buildMessages(promptResult.systemPrompt, question, conversationHistory);

    // Attempt streaming first
    if (onToken) {
      try {
        const streamStart = Date.now();
        const stream = await withTimeout(
          groq.chat.completions.create({
            model: GROQ_MODEL,
            temperature: TEMPERATURE,
            max_tokens: MAX_TOKENS,
            stream: true,
            messages,
          }),
          GROQ_TIMEOUT_MS
        );

        let fullResponse = "";
        let outputTokens = 0;
        for await (const chunk of stream) {
          const token = chunk.choices[0]?.delta?.content || "";
          if (token) {
            fullResponse += token;
            outputTokens++;
            onToken(token);
          }
        }

        console.log("[KatibaIQ] Groq stream complete | model: " + GROQ_MODEL +
          " | output_tokens_approx: " + outputTokens +
          " | time_ms: " + (Date.now() - streamStart));

        return fullResponse;

      } catch (streamErr) {
        // Streaming failed — fall back silently, user wont notice
        console.error("[KatibaIQ] Stream failed, falling back:", streamErr.message);
        return await generateFullResponse(groq, promptResult.systemPrompt, question, conversationHistory, onToken);
      }
    }

    // No onToken — return full response directly
    return await generateFullResponse(groq, promptResult.systemPrompt, question, conversationHistory, null);

  } catch (err) {
    const errorMsg = "Something went wrong. Please try again in a moment.";
    console.error("[KatibaIQ] generateResponse fatal error:", err.message);
    if (onToken) onToken(errorMsg);
    return errorMsg;
  }
}

module.exports = { generateResponse };