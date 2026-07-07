const { InferenceClient } = require("@huggingface/inference");
const { Pinecone } = require("@pinecone-database/pinecone");

const EMBEDDING_MODEL = "sentence-transformers/all-MiniLM-L6-v2";
const INDEX_NAME = "katibaiq";
const TOP_K = 5;

const HIGH_CONFIDENCE = 0.5;
const MEDIUM_CONFIDENCE = 0.3;

// Embedding reliability settings — added to fix the observed 600ms-27s
// latency swings on HuggingFace's free tier. Three changes:
//   1. Pin the provider so the SDK stops re-deciding "auto" on every call
//      (that decision itself was adding overhead on every single request).
//   2. An 8-second timeout + one automatic retry, so a slow moment gets
//      caught and retried instead of the whole app just hanging.
//   3. A same-session cache, so repeating a question (common in live demos)
//      is instant the second time. This does NOT survive a fresh Vercel
//      cold start — it only helps within one running server instance.
const EMBEDDING_TIMEOUT_MS = 8000;
const EMBEDDING_PROVIDER = "hf-inference";
const embeddingCache = new Map();
const EMBEDDING_CACHE_MAX = 200;

// Known source_file values from the locked 27-document corpus (master context Section 4).
// Used to resolve a spoken Act name (e.g. "land act") to its exact stored
// source_file slug (e.g. "land-act-2012") for a precise Pinecone $eq filter.
// Pinecone does NOT support partial/contains string matching in filters
// (confirmed: only $eq, $ne, $gt, $gte, $lt, $lte, $in, $nin are supported)
// so exact resolution is required, not a "contains" trick.
const KNOWN_ACT_SOURCES = {
  "kenya citizenship and immigration act": "kenya-citizenship-and-immigration-act",
  "marriage act": "marriage-act-2014",
  "fair administrative action act": "fair-administrative-action-act-2015",
  "criminal procedure code": "criminal-procedure-code",
  "national police service act": "national-police-service-act-2011",
  "kenya national human rights and equality commission act": "knchr-act",
  "access to information act": "access-to-information-act-2016",
  "basic education act": "basic-education-act-2013",
  "national land commission act": "national-land-commission-act-2012",
  "land act": "land-act-2012",
  "ethics and anti-corruption commission act": "ethics-and-anti-corruption-commission-act-2011",
  "leadership and integrity act": "leadership-and-integrity-act-2012",
  "elections act": "elections-act-2011",
  "political parties act": "political-parties-act-2011",
  "county governments act": "county-governments-act-2012",
  "urban areas and cities act": "urban-areas-cities-act-2011",
  "public finance management act": "pfma-2012",
  "national government constituencies development fund act": "ngcdf-act-2015",
  "public service commission act": "public-service-commission-act-2017",
  "national security council act": "national-security-council-act-2012",
};

let hfClient = null;
let pineconeIndex = null;

async function getHfClient() {
  if (!hfClient) {
    if (!process.env.HF_TOKEN) throw new Error("HF_TOKEN not found in environment");
    hfClient = new InferenceClient(process.env.HF_TOKEN);
  }
  return hfClient;
}

async function getPineconeIndex() {
  if (!pineconeIndex) {
    if (!process.env.PINECONE_API_KEY) throw new Error("PINECONE_API_KEY not found in environment");
    const pc = new Pinecone({ apiKey: process.env.PINECONE_API_KEY });
    const indexModel = await pc.describeIndex(INDEX_NAME);
    pineconeIndex = pc.index({ host: indexModel.host });
  }
  return pineconeIndex;
}

// ─── Embedding: timeout + single retry + cache ─────────────────────
function withEmbedTimeout(promise, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(label + " timed out after " + EMBEDDING_TIMEOUT_MS + "ms")), EMBEDDING_TIMEOUT_MS)
    ),
  ]);
}

async function embedQueryOnce(hf, questionText) {
  const result = await hf.featureExtraction({
    model: EMBEDDING_MODEL,
    inputs: questionText,
    provider: EMBEDDING_PROVIDER,
  });
  let vector = result;
  if (Array.isArray(vector[0])) vector = vector[0];
  return Array.from(vector);
}

async function embedQuery(questionText) {
  const cacheKey = questionText.trim().toLowerCase().replace(/\s+/g, " ");
  if (embeddingCache.has(cacheKey)) return embeddingCache.get(cacheKey);

  const hf = await getHfClient();
  let vector;
  try {
    vector = await withEmbedTimeout(embedQueryOnce(hf, questionText), "Embedding request");
  } catch (firstErr) {
    console.warn("[KatibaIQ] Embedding attempt 1 failed (" + firstErr.message + "), retrying once...");
    vector = await withEmbedTimeout(embedQueryOnce(hf, questionText), "Embedding retry");
  }

  if (embeddingCache.size >= EMBEDDING_CACHE_MAX) {
    embeddingCache.delete(embeddingCache.keys().next().value);
  }
  embeddingCache.set(cacheKey, vector);
  return vector;
}

async function queryPinecone(vector) {
  const index = await getPineconeIndex();
  const results = await index.query({ vector, topK: TOP_K, includeMetadata: true });
  return results.matches || [];
}

function getConfidenceTier(topScore) {
  if (topScore >= HIGH_CONFIDENCE) return "high";
  if (topScore >= MEDIUM_CONFIDENCE) return "medium";
  return "low";
}

function formatContext(matches) {
  return matches
    .map((match, i) => {
      const meta = match.metadata || {};
      const sourceLabel = meta.article_reference
        ? meta.article_reference + ", " + formatSourceName(meta.source_file)
        : formatSourceName(meta.source_file);
      return "[Source " + (i + 1) + ": " + sourceLabel + "]\n" + (meta.text || "");
    })
    .join("\n\n");
}

function formatSourceName(rawName) {
  if (!rawName) return "Unknown source";
  return rawName
    .split("-")
    .map((word) => (word.match(/^\d{4}$/) ? word : word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}

// Resolve a spoken Act name to its exact source_file slug using the known
// document list. Returns null if no confident match is found — caller
// should fall back gracefully, not assume a match exists.
function resolveSourceFile(sourceHint) {
  if (!sourceHint) return null;
  const normalized = sourceHint.toLowerCase().trim();
  // exact match first
  if (KNOWN_ACT_SOURCES[normalized]) return KNOWN_ACT_SOURCES[normalized];
  // fallback: partial match against known Act names (client-side, not Pinecone-side)
  for (const [actName, slug] of Object.entries(KNOWN_ACT_SOURCES)) {
    if (actName.includes(normalized) || normalized.includes(actName)) {
      return slug;
    }
  }
  return null;
}

function detectExactCitation(questionText) {
  const match = questionText.match(/\b(article|section)\s+(\d+)/i);
  if (!match) return null;
  const type = match[1].charAt(0).toUpperCase() + match[1].slice(1).toLowerCase();
  const number = match[2];
  const articleReference = type + " " + number;
  let sourceHint = null;
  if (type === "Section") {
    const actMatch = questionText.match(/of the\s+([a-z\s]+?act)/i);
    if (actMatch) sourceHint = actMatch[1].trim().toLowerCase();
  }
  return { articleReference, type, sourceHint };
}

// FIX (real fix this time): build a COMPOUND Pinecone filter using $and,
// checking article_reference AND source_file together IN THE SAME QUERY —
// not search-then-narrow client-side, which previous attempts relied on
// and which failed because topK candidates didn't always include the
// specific Act's chunk. A compound filter guarantees Pinecone only
// considers chunks matching BOTH conditions from the start.
async function queryByArticleReference(citation, queryVector) {
  const index = await getPineconeIndex();

  let filter;
  const resolvedSource = resolveSourceFile(citation.sourceHint);

  if (resolvedSource) {
    // Named Act resolved to an exact source_file — compound filter guarantees correctness
    filter = {
      "$and": [
        { article_reference: { "$eq": citation.articleReference } },
        { source_file: { "$eq": resolvedSource } },
      ],
    };
  } else {
    // No named Act (or couldn't resolve it) — filter on article_reference alone,
    // may return multiple Acts' chunks, all clearly labelled in formatContext()
    filter = { article_reference: { "$eq": citation.articleReference } };
  }

  const results = await index.query({
    vector: queryVector,
    topK: TOP_K,
    includeMetadata: true,
    filter,
  });

  return results.matches || [];
}

const MAX_QUESTION_LENGTH = 500;

async function retrieve(questionText) {
  if (!questionText || !questionText.trim()) throw new Error("Question text is required");
  let trimmedQuestion = questionText.trim();
  if (trimmedQuestion.length > MAX_QUESTION_LENGTH) {
    trimmedQuestion = trimmedQuestion.substring(0, MAX_QUESTION_LENGTH);
  }

  try {
    const vector = await embedQuery(trimmedQuestion);
    const citation = detectExactCitation(trimmedQuestion);

    if (citation) {
      const exactMatches = await queryByArticleReference(citation, vector);
      if (exactMatches.length > 0) {
        return {
          tier: "high",
          topScore: 1.0,
          matches: exactMatches,
          context: formatContext(exactMatches),
          retrievalMethod: "exact-citation",
        };
      }
    }

    const matches = await queryPinecone(vector);
    const topScore = matches[0]?.score || 0;
    const tier = getConfidenceTier(topScore);
    const context = tier === "low" ? "" : formatContext(matches);

    return { tier, topScore, matches, context, retrievalMethod: "vector-search" };
  } catch (err) {
    console.error("Retrieval error:", err.message);
    return {
      tier: "error",
      topScore: 0,
      matches: [],
      context: "",
      retrievalMethod: "error",
      errorMessage: "Something went wrong while searching. Please try again in a moment.",
    };
  }
}

module.exports = {
  retrieve,
  embedQuery,
  queryPinecone,
  formatContext,
  getConfidenceTier,
  detectExactCitation,
  queryByArticleReference,
  resolveSourceFile,
};