const fs = require("fs");
const path = require("path");
function loadEnv() {
  const lines = fs.readFileSync(path.join(__dirname, "..", ".env.local"), "utf-8").split("\n");
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith("#")) continue;
    const i = t.indexOf("=");
    if (i === -1) continue;
    process.env[t.substring(0,i).trim()] = t.substring(i+1).trim();
  }
}
loadEnv();

const { generateResponse } = require("../lib/generateResponse");

const TEST_QUESTIONS = [
  {
    label: "HIGH CONFIDENCE — exact Article lookup",
    question: "What does Article 43 say about economic and social rights?",
    history: [],
  },
  {
    label: "HIGH CONFIDENCE — general constitutional question",
    question: "How is the President of Kenya elected?",
    history: [],
  },
  {
    label: "LOW CONFIDENCE — out of scope",
    question: "What is the capital of France?",
    history: [],
  },
  {
    label: "CONVERSATION CONTINUITY — follow-up question",
    question: "Does that apply to county governments too?",
    history: [
      { role: "user", content: "How is the President of Kenya elected?" },
      { role: "assistant", content: "According to Article 136 of the Constitution of Kenya 2010, the President is elected by registered voters in a national election..." },
    ],
  },
];

async function runTest(test) {
  console.log("\n" + "=".repeat(70));
  console.log("TEST: " + test.label);
  console.log("QUESTION: " + test.question);
  if (test.history.length > 0) {
    console.log("HISTORY: " + test.history.length + " prior turns passed");
  }
  console.log("=".repeat(70));

  const start = Date.now();
  let tokenCount = 0;
  process.stdout.write("\nRESPONSE: ");

  const fullResponse = await generateResponse(
    test.question,
    test.history,
    (token) => {
      process.stdout.write(token);
      tokenCount++;
    }
  );

  console.log("\n\nTOTAL TIME: " + (Date.now() - start) + "ms | TOKENS STREAMED: " + tokenCount);
}

async function runAll() {
  console.log("=== KatibaIQ — Stage 6 Full Pipeline Test ===\n");
  for (const test of TEST_QUESTIONS) {
    try {
      await runTest(test);
    } catch (err) {
      console.error("\nERROR on test [" + test.label + "]:", err.message);
    }
  }
  console.log("\n\n=== ALL TESTS COMPLETE ===");
}

runAll();
