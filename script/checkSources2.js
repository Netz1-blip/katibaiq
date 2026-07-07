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
  const { InferenceClient } = require("@huggingface/inference");
  const hf = new InferenceClient(process.env.HF_TOKEN);
  const emb = await hf.featureExtraction({ model: "sentence-transformers/all-MiniLM-L6-v2", inputs: "land act section 12" });
  const vector = Array.from(Array.isArray(emb[0]) ? emb[0] : emb);
  // Filter ONLY by source_file = land-act-2012, see ALL its article_reference values
  const results = await index.query({ vector, topK: 10, includeMetadata: true, filter: { source_file: { "$eq": "land-act-2012" } } });
  console.log("Chunks with source_file=land-act-2012:");
  console.log("Total found: " + results.matches.length);
  results.matches.forEach(m => console.log("  article_reference: \"" + m.metadata.article_reference + "\" | score: " + m.score));
}
run().catch(e => console.error("ERROR:", e.message));
