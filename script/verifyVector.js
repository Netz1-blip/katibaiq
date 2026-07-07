// ============================================================
// KatibaIQ — Spot Check: Verify a vector was stored correctly
// Run: node script/verifyVector.js
// ============================================================

const { Pinecone } = require("@pinecone-database/pinecone");
const fs = require("fs");
const path = require("path");

function loadEnv() {
  const envPath = path.join(__dirname, "..", ".env.local");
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

const INDEX_NAME = "katibaiq";
const CHECK_ID = "00-anchor__constitution-of-kenya-2010_chunk_000";

async function run() {
  const pc = new Pinecone({ apiKey: process.env.PINECONE_API_KEY });
  const indexModel = await pc.describeIndex(INDEX_NAME);
  const index = pc.index({ host: indexModel.host });

  console.log(`Fetching vector: ${CHECK_ID}\n`);
  const result = await index.fetch({ ids: [CHECK_ID] });

  const record = result.records?.[CHECK_ID] || result.vectors?.[CHECK_ID];

  if (!record) {
    console.log("NOT FOUND — something is wrong.");
    console.log("Raw result:", JSON.stringify(result, null, 2));
    return;
  }

  console.log("=== VECTOR FOUND ===");
  console.log("ID:", record.id);
  console.log("Vector length:", record.values?.length, "(should be 384)");
  console.log("First 5 values:", record.values?.slice(0, 5));
  console.log("\n=== METADATA ===");
  console.log(JSON.stringify(record.metadata, null, 2));

  // Also check overall index stats properly
  console.log("\n=== INDEX STATS ===");
  const stats = await index.describeIndexStats();
  console.log(JSON.stringify(stats, null, 2));
}

run().catch((err) => console.error("ERROR:", err.message));