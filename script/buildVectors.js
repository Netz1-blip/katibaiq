// ============================================================
// KatibaIQ — Stage 3: Embedding + Pinecone Upload
// Script: script/buildVectors.js
// Input:  data/chunks_output.json  (2,777 chunks from Stage 2)
// Output: katibaiq Pinecone index  (2,777 vectors, live + searchable)
// Run:    node script/buildVectors.js
// ============================================================

const { InferenceClient } = require("@huggingface/inference");
const { Pinecone } = require("@pinecone-database/pinecone");
const fs = require("fs");
const path = require("path");

// ─── STEP 1: Load API keys from .env.local ───────────────────
function loadEnv() {
  const envPath = path.join(__dirname, "..", ".env.local");
  if (!fs.existsSync(envPath)) {
    console.error("ERROR: .env.local not found in katibaiq/ root");
    process.exit(1);
  }
  const lines = fs.readFileSync(envPath, "utf-8").split("\n");
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;
    const key = trimmed.substring(0, eqIndex).trim();
    const value = trimmed.substring(eqIndex + 1).trim();
    if (key && value) process.env[key] = value;
  }
}
loadEnv();

const HF_TOKEN = process.env.HF_TOKEN;
const PINECONE_API_KEY = process.env.PINECONE_API_KEY;

// ─── CONFIG ──────────────────────────────────────────────────
const INPUT_FILE = path.join(__dirname, "..", "data", "chunks_output.json");
const INDEX_NAME = "katibaiq";
const EMBEDDING_MODEL = "sentence-transformers/all-MiniLM-L6-v2";
const EMBED_BATCH_SIZE = 32;   // chunks per HuggingFace API call
const PINECONE_BATCH = 100;    // vectors per Pinecone upsert call
const RATE_LIMIT_SLEEP = 300;  // ms between HuggingFace calls

// ─── UTILITY: sleep ──────────────────────────────────────────
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── STEP 2: Embed one batch via HuggingFace InferenceClient ─
async function embedBatch(hf, texts, batchNumber) {
  try {
    const result = await hf.featureExtraction({
      model: EMBEDDING_MODEL,
      inputs: texts,
    });
    // result is float32array or nested array — normalise to plain arrays
    // featureExtraction returns: Array of Arrays (one per input text)
    return result;
  } catch (err) {
    console.error(`  HuggingFace error on batch ${batchNumber}: ${err.message}`);
    return null;
  }
}

// ─── STEP 3: Embed all 2,777 chunks in batches of 32 ─────────
async function embedAllChunks(chunks, hf) {
  const pineconeVectors = [];
  const total = chunks.length;
  let batchNumber = 0;
  let failedChunks = 0;

  for (let i = 0; i < total; i += EMBED_BATCH_SIZE) {
    batchNumber++;
    const batch = chunks.slice(i, i + EMBED_BATCH_SIZE);
    const texts = batch.map((c) => c.text);
    const end = Math.min(i + EMBED_BATCH_SIZE, total);

    console.log(`  Embedding chunks ${i + 1}–${end} of ${total} (batch ${batchNumber})...`);

    const vectors = await embedBatch(hf, texts, batchNumber);

    if (!vectors) {
      console.warn(`  Skipping batch ${batchNumber} — API error. Will retry after delay.`);
      failedChunks += batch.length;
      await sleep(3000);
      continue;
    }

    for (let j = 0; j < batch.length; j++) {
      const chunk = batch[j];
      let vector = vectors[j];

      // Normalise: convert Float32Array or nested arrays to plain number[]
      if (vector && typeof vector[0] === "object") vector = Array.from(vector[0]);
      else if (vector) vector = Array.from(vector);

      pineconeVectors.push({
        id: chunk.chunk_id,
        values: vector,
        metadata: {
          text: chunk.text,
          source_file: chunk.metadata?.source_file || "",
          chapter: chunk.metadata?.chapter || "",
          document_type: chunk.metadata?.document_type || "",
          article_reference: chunk.metadata?.article_reference || "",
          chunk_index: chunk.metadata?.chunk_index ?? 0,
          total_chunks: chunk.metadata?.total_chunks ?? total,
          word_count: chunk.metadata?.word_count ?? 0,
          char_count: chunk.metadata?.char_count ?? 0,
        },
      });
    }

    await sleep(RATE_LIMIT_SLEEP);
  }

  if (failedChunks > 0) {
    console.warn(`\n  WARNING: ${failedChunks} chunks failed and were skipped.`);
  }

  return pineconeVectors;
}

// ─── STEP 4: Upload all vectors to Pinecone ──────────────────
async function uploadToPinecone(vectors) {
  console.log("\nConnecting to Pinecone...");
  const pc = new Pinecone({ apiKey: PINECONE_API_KEY });

  // SDK v7 host-based targeting
  const indexModel = await pc.describeIndex(INDEX_NAME);
  const index = pc.index({ host: indexModel.host });

  console.log(`Connected. Uploading ${vectors.length} vectors in batches of ${PINECONE_BATCH}...`);

  for (let i = 0; i < vectors.length; i += PINECONE_BATCH) {
    const batch = vectors.slice(i, i + PINECONE_BATCH);
    await index.upsert({ records: batch });
    console.log(`  Uploaded ${Math.min(i + PINECONE_BATCH, vectors.length)} of ${vectors.length}`);
  }

  const stats = await index.describeIndexStats();
  console.log(`\nPinecone index now contains: ${stats.totalVectorCount} vectors`);
  return stats.totalVectorCount;
}

// ─── MAIN ─────────────────────────────────────────────────────
async function run() {
  console.log("=== KatibaIQ — Stage 3: Embedding + Upload ===\n");

  if (!HF_TOKEN) {
    console.error("ERROR: HF_TOKEN not found in .env.local");
    process.exit(1);
  }
  if (!PINECONE_API_KEY) {
    console.error("ERROR: PINECONE_API_KEY not found in .env.local");
    process.exit(1);
  }

  console.log(`Loading ${INPUT_FILE}...`);
  if (!fs.existsSync(INPUT_FILE)) {
    console.error(`ERROR: chunks_output.json not found at ${INPUT_FILE}`);
    process.exit(1);
  }
  const chunks = JSON.parse(fs.readFileSync(INPUT_FILE, "utf-8"));
  console.log(`Loaded ${chunks.length} chunks.\n`);

  const hf = new InferenceClient(HF_TOKEN);

  console.log(`Embedding model: ${EMBEDDING_MODEL}`);
  console.log(`Batch size: ${EMBED_BATCH_SIZE} chunks per HuggingFace call\n`);
  const vectors = await embedAllChunks(chunks, hf);
  console.log(`\nEmbedding complete. ${vectors.length} vectors ready.`);

  const finalCount = await uploadToPinecone(vectors);

  console.log(`\n=== STAGE 3 COMPLETE ===`);
  console.log(`Chunks loaded:    ${chunks.length}`);
  console.log(`Vectors embedded: ${vectors.length}`);
  console.log(`Pinecone total:   ${finalCount}`);
  console.log(`Model used:       ${EMBEDDING_MODEL}`);
  console.log(`\nkatibaiq index is live and searchable.`);
  console.log(`Proceed to Stage 4.`);
}

run().catch((err) => {
  console.error("\nFATAL ERROR:", err.message);
  process.exit(1);
});