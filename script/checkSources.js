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
const { Pinecone } = require("@pinecone-database/pinecone");
async function run() {
  const pc = new Pinecone({ apiKey: process.env.PINECONE_API_KEY });
  const im = await pc.describeIndex("katibaiq");
  const index = pc.index({ host: im.host });
  // Real embedded vector for "land act section 12" - using a real question, not zero vector
  const { InferenceClient } = require("@huggingface/inference");
  const hf = new InferenceClient(process.env.HF_TOKEN);
  const emb = await hf.featureExtraction({ model: "sentence-transformers/all-MiniLM-L6-v2", inputs: "land act section 12" });
  const vector = Array.isArray(emb[0]) ? emb[0] : emb;
  const results = await index.query({ vector: Array.from(vector), topK: 5, includeMetadata: true, filter: { article_reference: { "$eq": "Section 12" } } });
  console.log("Matches for article_reference=Section 12:");
  results.matches.forEach(m => console.log("  source_file: \"" + m.metadata.source_file + "\" | score: " + m.score));
}
run().catch(e => console.error("ERROR:", e.message));
