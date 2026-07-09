# KatibaIQ

A retrieval-augmented system for the Constitution of Kenya 2010. It answers questions using the actual source text — the Constitution, 20 implementing Acts, and 6 Supreme Court Advisory Opinions — and cites the exact Article or Section behind every answer.

**Live: [katibaiq.vercel.app](https://katibaiq.vercel.app)**

Built by [Netz](https://linkedin.com/in/neithen-muhong).

## Overview

KatibaIQ retrieves relevant provisions from an indexed corpus before generating a response, and refuses to answer when nothing relevant is found rather than falling back on the model's general knowledge. Exact citations ("Article 43", "Section 12 of the Land Act") are resolved through direct metadata filtering rather than similarity search, since precision matters more than recall for that case. Advisory Opinions are treated as interpretation and never presented as the Constitution's own text.

## How it works

Incoming messages are first checked against a lightweight local classifier for greetings, thanks, and identity questions. These are routed to a short, separately-scoped LLM call rather than through retrieval, so they resolve quickly and read naturally instead of off a fixed script. A local fallback string covers the case where that call fails.

Everything else goes through retrieval. Messages containing an explicit citation ("Article 43", "Section 12") are detected via pattern match and routed to a compound Pinecone metadata filter — matching on both the provision reference and, where a specific Act is named, the source document — since section numbers are not unique across the corpus. All other queries are embedded (HuggingFace, `all-MiniLM-L6-v2`) and resolved through vector similarity search against the indexed corpus.

Retrieval results are scored into three confidence tiers. Below threshold, the system returns a direct "not found" response without invoking the LLM at all — there is no code path by which the model can generate an answer for a query that returned no relevant context. Mid-confidence results are answered with a visible disclaimer. High-confidence results are streamed token-by-token with full inline citations.

## Stack

- **Runtime:** Node.js (CommonJS), Vercel serverless functions
- **Vector store:** Pinecone
- **Embeddings:** HuggingFace, `sentence-transformers/all-MiniLM-L6-v2`
- **LLM:** Groq, Llama 3.3 70B
- **Chunking:** LangChain, with separators tuned to legal document structure (Article/Section boundaries rather than fixed-length splitting)
- **Frontend:** HTML/CSS/JS, no framework — streamed markdown rendering

## Corpus

27 source documents, chunked into 2,777 indexed passages: the Constitution of Kenya 2010 as the anchor document, 20 Acts of Parliament covering citizenship, the Bill of Rights, land and environment, leadership and integrity, elections, devolved government, public finance, public service, and national security, plus 6 Supreme Court Advisory Opinions as an interpretive layer.

## Setup

```bash
git clone https://github.com/Netz1-blip/katibaiq.git
cd katibaiq
npm install
```

Set the following in `.env.local`:
```
PINECONE_API_KEY=
HF_TOKEN=
GROQ_API_KEY=
```

```bash
npx vercel dev
```

## Scope

KatibaIQ answers questions about constitutional provisions, statutory Acts, and the indexed Advisory Opinions. It does not give advice on a specific legal dispute, predict how a court would rule, cover case law outside the indexed opinions, or address county-level bylaws. Queries outside this scope receive an explicit statement to that effect rather than a best-effort answer.

## Roadmap

- Hybrid BM25 + vector retrieval with cross-encoder reranking, for full disambiguation of section references that appear in multiple Acts
- Migration to a paid embedding endpoint for consistent latency at scale

## License and use

Not legal advice. Provided for informational and educational purposes. For matters requiring legal counsel, consult a qualified advocate or refer to [kenyalaw.org](https://www.kenyalaw.org).
