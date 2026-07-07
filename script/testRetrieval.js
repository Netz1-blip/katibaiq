// ============================================================
// KatibaIQ — Stage 4 Test: Run real questions through retrieval
// File: script/testRetrieval.js
// Run: node script/testRetrieval.js
// Purpose: One-time manual test — NOT part of the live pipeline.
//          Lets us see real Pinecone results before wiring this
//          into api/chat.js.
// ============================================================

const fs = require("fs");
const path = require("path");

// ─── Load .env.local the same way buildVectors.js does ───────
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

const { retrieve } = require("../lib/retrieval");

// ─── Test questions — mix of clear, vague, and irrelevant ─────
const TEST_QUESTIONS = [
  "What does Article 43 say about economic and social rights?",
  "How is the President of Kenya elected?",
  "What is the role of the Senate in revenue bills?",
  "What is the capital of France?", // should trigger low confidence
  "What does Section 12 of the Land Act say?", // tests Section disambiguation with named Act
  "What does Section 7 say?", // tests Section WITHOUT named Act — should show multiple sources clearly
];

async function runTest(question) {
  console.log("\n" + "=".repeat(70));
  console.log(`QUESTION: ${question}`);
  console.log("=".repeat(70));

  const start = Date.now();
  const result = await retrieve(question);
  const elapsed = Date.now() - start;

  console.log(`\nConfidence tier: ${result.tier.toUpperCase()}`);
  console.log(`Top score: ${result.topScore.toFixed(4)}`);
  console.log(`Time taken: ${elapsed}ms`);
  console.log(`Matches found: ${result.matches.length}`);

  console.log("\n--- TOP 3 MATCHES (raw) ---");
  result.matches.slice(0, 3).forEach((m, i) => {
    console.log(`\n${i + 1}. Score: ${m.score.toFixed(4)}`);
    console.log(`   ID: ${m.id}`);
    console.log(`   Article: ${m.metadata?.article_reference || "(none)"}`);
    console.log(`   Source: ${m.metadata?.source_file}`);
    console.log(`   Text preview: ${(m.metadata?.text || "").substring(0, 150)}...`);
  });

  if (result.context) {
    console.log("\n--- FORMATTED CONTEXT (what Stage 5 will receive) ---");
    console.log(result.context.substring(0, 500) + (result.context.length > 500 ? "...\n[truncated]" : ""));
  } else {
    console.log("\n--- NO CONTEXT BUILT (low confidence — would redirect user) ---");
  }
}

async function runAll() {
  console.log("=== KatibaIQ — Stage 4 Retrieval Test ===");
  for (const q of TEST_QUESTIONS) {
    try {
      await runTest(q);
    } catch (err) {
      console.error(`\nERROR on question "${q}":`, err.message);
    }
  }
  console.log("\n\n=== TEST COMPLETE ===");
}

runAll();