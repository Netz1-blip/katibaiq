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

const { detectExactCitation, queryByArticleReference } = require("../lib/retrieval");
const { Pinecone } = require("@pinecone-database/pinecone");

async function run() {
  console.log("=== STEP 1: Test the regex detection directly ===\n");

  const testQuestions = [
    "What does Section 12 of the Land Act say?",
    "What does Section 7 say?",
  ];

  for (const q of testQuestions) {
    const citation = detectExactCitation(q);
    console.log("Question: " + q);
    console.log("Detected citation:", JSON.stringify(citation));
    console.log("");
  }

  console.log("\n=== STEP 2: Check what article_reference values ACTUALLY exist in Pinecone for Land Act ===\n");

  const pc = new Pinecone({ apiKey: process.env.PINECONE_API_KEY });
  const indexModel = await pc.describeIndex("katibaiq");
  const index = pc.index({ host: indexModel.host });

  const dummyVector = new Array(384).fill(0);
  const results = await index.query({
    vector: dummyVector,
    topK: 10,
    includeMetadata: true,
    filter: { source_file: { "$eq": "land-act-2012" } },
  });

  console.log("Found " + results.matches.length + " Land Act chunks (sample of 10):\n");
  results.matches.forEach((m, i) => {
    console.log((i + 1) + ". article_reference: \"" + m.metadata?.article_reference + "\" | id: " + m.id);
  });

  console.log("\n=== STEP 3: Directly test queryByArticleReference (Section 12) ===\n");
  const directTest = await queryByArticleReference({ articleReference: "Section 12", sourceHint: null });
  console.log("Direct filter for Section 12 (no source hint) found: " + directTest.length + " matches");
  if (directTest.length > 0) {
    directTest.slice(0, 3).forEach((m, i) => {
      console.log("  " + (i+1) + ". source: " + m.metadata?.source_file + " | article_reference: \"" + m.metadata?.article_reference + "\"");
    });
  }
}

run().catch((err) => console.error("ERROR:", err.message));
