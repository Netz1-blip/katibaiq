// lib/smallTalk.js
// Catches greetings, thanks, farewells, and basic "who are you" questions
// BEFORE they reach retrieval — these aren't constitutional lookups, and
// without this they'd fall through to the "low confidence" tier and get
// a cold "I don't have information matching that" response AFTER burning
// a ~4 second HuggingFace embedding call for nothing (confirmed in testing:
// small-talk hits resolve in ~350-430ms, missed ones cost 3800-4500ms).
//
// Covers English, standard Swahili, and common Kenyan Sheng/casual variants
// (niaje, vipi, poa, sasa, mambo), plus common typed shorthand (who r u,
// who a u) since that's realistic day-to-day typing, not textbook phrasing.

// Word-count guard: only treat a message as small talk if it's SHORT.
// Without this, something like "hi, what does article 43 say about
// housing rights" would get caught by the greeting pattern and answered
// with "Karibu!" instead of the real constitutional answer it deserves.
const SMALL_TALK_MAX_WORDS = 7;

const GREETING_WORDS = [
  "hi", "hello", "hey", "heya", "yo", "sup", "howdy", "greetings",
  "good morning", "good afternoon", "good evening", "good day",
  "how are you", "hows it going", "how's it going", "what's up", "whats up", "whats good",
  "habari", "habari yako", "habari gani",
  "habari za asubuhi", "habari za mchana", "habari za jioni",
  "niaje", "vipi", "mambo", "mambo vipi", "sasa", "poa", "salama", "shikamoo",
];

const THANKS_WORDS = [
  "thank you", "thanks", "thank u", "thx", "ty",
  "much appreciated", "appreciate it", "appreciate you",
  "asante", "asante sana", "shukrani", "shukrani sana",
];

const FAREWELL_WORDS = [
  "bye", "goodbye", "good night", "goodnight",
  "see you", "see ya", "later", "catch you later",
  "kwaheri", "tutaonana", "baadaye", "usiku mwema",
];

const IDENTITY_PHRASES = [
  "who are you", "who a u", "who r u", "who ru", "whoru", "who dis", "who's this", "whos this",
  "what are you", "r u a bot", "are u a bot", "are you a bot", "are you real",
  "what can you do", "what do you do",
  "tell me about yourself", "what is katibaiq",
  "unaweza kufanya nini", "wewe ni nani", "ni nani wewe", "unafanya nini",
];

const SWAHILI_HINT_RE = /\b(habari|niaje|sasa|asante|kwaheri|karibu|tutaonana|mambo|vipi|poa|salama|shukrani|baadaye)\b/i;

function toRegex(words, anchorStart) {
  const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = "(" + escaped.join("|") + ")";
  return anchorStart ? new RegExp("^" + pattern + "\\b", "i") : new RegExp("\\b" + pattern + "\\b", "i");
}

const GREETING_RE = toRegex(GREETING_WORDS, true);   // must be at the start of the message
const THANKS_RE = toRegex(THANKS_WORDS, false);       // can appear anywhere
const FAREWELL_RE = toRegex(FAREWELL_WORDS, true);    // must be at the start
const IDENTITY_RE = toRegex(IDENTITY_PHRASES, false); // can appear anywhere

const RESPONSES = {
  en: {
    greeting: "Karibu! 👋 I'm **KatibaIQ** — ask me anything about the Constitution of Kenya 2010, its implementing Acts, or Supreme Court Advisory Opinions, and I'll answer with the exact Article or Section cited. What would you like to know?",
    thanks: "You're welcome! Let me know if you have another question about the Constitution.",
    farewell: "Kwaheri! Come back anytime you have a question about the Constitution of Kenya.",
    identity: "I'm **KatibaIQ**, a constitutional intelligence assistant for Kenya. I answer using the Constitution of Kenya 2010, 20 implementing Acts, and 6 Supreme Court Advisory Opinions — always citing the exact Article or Section. I don't give legal advice or predict court outcomes. What would you like to ask?",
  },
  sw: {
    greeting: "Karibu! 👋 Mimi ni **KatibaIQ** — niulize chochote kuhusu Katiba ya Kenya 2010, Sheria zake, au Maoni ya Ushauri ya Mahakama Kuu, nami nitakujibu nikitaja Kifungu au Sehemu husika. Unataka kujua nini?",
    thanks: "Karibu sana! Niambie kama una swali lingine kuhusu Katiba.",
    farewell: "Kwaheri! Rudi wakati wowote ukiwa na swali kuhusu Katiba ya Kenya.",
    identity: "Mimi ni **KatibaIQ**, msaidizi wa akili ya kikatiba kwa Kenya. Ninajibu kwa kutumia Katiba ya Kenya 2010, Sheria 20 zinazoitekeleza, na Maoni 6 ya Ushauri ya Mahakama Kuu — nikitaja Kifungu au Sehemu kila wakati. Sitoi ushauri wa kisheria wala kutabiri maamuzi ya mahakama. Unataka kuuliza nini?",
  },
};

// Returns null if this isn't small talk — caller should proceed to normal
// retrieval in that case. Order matters: identity/thanks checked before
// the plainer greeting/farewell patterns, and a long real question never
// gets swallowed (word-count guard below).
function detectSmallTalk(questionText) {
  const q = questionText.trim().toLowerCase();
  if (!q) return null;

  const wordCount = q.split(/\s+/).length;
  if (wordCount > SMALL_TALK_MAX_WORDS) return null;

  if (IDENTITY_RE.test(q)) return "identity";
  if (THANKS_RE.test(q)) return "thanks";
  if (FAREWELL_RE.test(q)) return "farewell";
  if (GREETING_RE.test(q)) return "greeting";
  return null;
}

function getSmallTalkResponse(questionText, type) {
  const lang = SWAHILI_HINT_RE.test(questionText.toLowerCase()) ? "sw" : "en";
  return RESPONSES[lang][type];
}

// ─── Groq-facing system prompt for small talk ──────────────────────
// This is what makes small talk feel human instead of keyword-matched:
// detectSmallTalk() above only decides WHETHER to route here (fast, free,
// local) — the actual reply is generated by Groq reading the real message,
// so "who a u", "niaje", "yo", or a phrasing no one thought to list all
// get a natural response with zero extra word-list maintenance.
//
// Deliberately NOT the main constitutional system prompt — much shorter,
// no citation rules, no retrieval context. If a real legal question is
// smuggled into a short greeting-like message, this prompt tells Groq to
// redirect rather than answer, since answering without retrieved context
// would risk exactly the fabrication risk the main pipeline exists to avoid.
function buildSmallTalkSystemPrompt() {
  return (
    "You are KatibaIQ, a friendly constitutional-intelligence assistant for Kenya. " +
    "The user just sent a short greeting, thanks, farewell, or a 'who are you' style " +
    "message — not a constitutional question. Respond warmly and briefly: 1-3 short " +
    "sentences, under 45 words total. Match the language and register of the user's " +
    "message — if they wrote in Swahili or Sheng/casual Kenyan phrasing, reply in kind " +
    "rather than defaulting to formal English. Where it fits naturally, mention that you " +
    "answer questions about the Constitution of Kenya 2010, its implementing Acts, and " +
    "Supreme Court Advisory Opinions, always citing the exact Article or Section. " +
    "Never answer an actual legal or constitutional question in this response, even if " +
    "one is mixed into the message — if you notice one, warmly ask the person to send it " +
    "as its own question so it gets a properly researched answer. Never claim to be human. " +
    "Use at most one emoji."
  );
}

module.exports = { detectSmallTalk, getSmallTalkResponse, buildSmallTalkSystemPrompt };