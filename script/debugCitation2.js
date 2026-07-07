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

const { Pinecone } = require("@pinecone-database/pinecone");

async function run() {
  const pc = new Pinecone({ apiKey: process.env.PINECONE_API_KEY });
  const indexModel = await pc.describeIndex("katibaiq");
  const index = pc.index({ host: indexModel.host });

  const dummyVector = new Array(384).fill(0);
  const results = await index.query({
    vector: dummyVector,
    topK: 20,
    includeMetadata: true,
  });

  console.log("Sample of " + results.matches.length + " chunks - REAL source_file values:\n");
  const uniqueSources = new Set();
  results.matches.forEach((m) => {
    uniqueSources.add(m.metadata?.source_file);
  });
  uniqueSources.forEach((s) => console.log("  \"" + s + "\""));

  console.log("\n--- Testing filter syntax explicitly ---");
  const filterTest = await index.query({
    vector: dummyVector,
    topK: 5,
    includeMetadata: true,
    filter: { document_type: { "$eq": "act" } },
  });
  console.log("Filter on document_type=act found: " + filterTest.matches.length + " matches");
  if (filterTest.matches.length > 0) {
    console.log("First match source_file: \"" + filterTest.matches[0].metadata?.source_file + "\"");
  }
}

run().catch((err) => console.error("ERROR:", err.message));
