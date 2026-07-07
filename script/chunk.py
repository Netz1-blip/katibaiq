"""
KATIBAIQ — STAGE 2: CHUNKING
Adapted from the Huduma Pipeline Stage 2 logic.

Real differences from the Huduma template, and why:

1. SEPARATOR PRIORITY EXTENDED FOR LEGAL STRUCTURE.
   Huduma's documents (Sacco reports, citizen guides) are prose --
   paragraph breaks ARE the natural unit of meaning, so \n\n first is
   correct there. KatibaIQ's documents are numbered legal text (Articles,
   Sections, Schedules). Splitting purely on \n\n risks cutting an
   Article in half with no record of which Article either half belongs
   to. So before falling back to paragraph breaks, this script first
   tries to split on numbered-provision boundaries.

2. article_reference IS ACTUALLY POPULATED, not left null.
   The Huduma template has no equivalent of this because Sacco reports
   don't have numbered provisions. For KatibaIQ this is the single most
   important metadata field -- it's what lets a retrieved chunk say
   "this came from Article 47" instead of just "this came from
   fair-administrative-action-act-2015". Populated via regex scan of
   each chunk's own text for the nearest Article/Section number.

3. chunk_id carries chapter prefix for readability in the Pinecone
   console, e.g. "ch04-bill-of-rights__marriage-act-2014_chunk_007".

4. Token/character math is UNCHANGED from Huduma -- that part was
   already correct and applies regardless of document type.

INPUT:  data/master_output.json (from Stage 1)
OUTPUT: data/chunks_output.json (for Stage 3)

USAGE:
    python script/chunk.py
"""

import re
import json
from langchain_text_splitters import RecursiveCharacterTextSplitter

# ─── CONFIG ─────────────────────────────────────────────────────────
INPUT_FILE = "data/master_output.json"
OUTPUT_FILE = "data/chunks_output.json"

# chunk_size=1600 chars ≈ 400 tokens (1 token ≈ 4 characters)
# chunk_overlap=200 chars ≈ 50 tokens of overlap between chunks
CHUNK_SIZE = 1600
CHUNK_OVERLAP = 200
MIN_CHARS = 50  # filter out chunks smaller than this
# ──────────────────────────────────────────────────────────────────────

# Regex to find "Article 47", "Section 12", "Schedule 4" etc. at the
# start of a numbered provision (handles the Constitution's plain
# "47. Fair administrative action" style too, since Articles in the
# Constitution PDF print as bare numbers followed by a period).
ARTICLE_PATTERN = re.compile(
    r"\b(Article|Section|Schedule)\s+(\d+[A-Za-z]?)\b",
    re.IGNORECASE,
)
# Matches the Constitution's own numbering style: "47. Fair administrative action"
BARE_NUMBERED_PATTERN = re.compile(r"(?:^|\n)\s*(\d{1,3})\.\s+[A-Z]")

# Table of Contents dot-leader pattern: "113. Mediation committees ........... 38"
# A REAL TOC line always has dots immediately followed by a page number.
# This is critical: oath templates in the Third Schedule also contain long
# dot runs for blank fill-in lines (e.g. "I, ………...........……, in full
# realisation..."), but those are followed by more PROSE, never a number.
# Requiring a trailing number is what correctly tells TOC junk apart from
# legitimate oath-blank content.
TOC_NOISE_PATTERN = re.compile(r"\.{5,}\s*\d+")

# Detects Schedule headings: "FIRST SCHEDULE", "SECOND SCHEDULE", etc.
# Once inside a Schedule, numbered list items (counties, oath sections,
# legislation tables) should NOT trigger the bare-number fallback --
# that fallback is for Article/Section headers, not list positions.
# Explicit "Article N" references found inside a Schedule are still
# trusted, since those are genuine cross-references, not list noise.
SCHEDULE_HEADING_PATTERN = re.compile(r"\b[A-Z]+\s+SCHEDULE\b")


def create_splitter():
    """
    LangChain splitter with separators tried in priority order.
    Legal provision boundaries are tried FIRST, then we fall back
    to the standard Huduma prose-splitting priority.
    """
    return RecursiveCharacterTextSplitter(
        chunk_size=CHUNK_SIZE,
        chunk_overlap=CHUNK_OVERLAP,
        separators=[
            "\n\nArticle ",   # constitutional article boundary
            "\n\nSection ",   # statutory section boundary
            "\n\nSchedule ",  # schedule boundary
            "\n\n",           # paragraph break (Huduma default priority)
            "\n",             # line break
            ". ",             # sentence end
            " ",              # word boundary -- last resort
        ],
    )


def detect_article_reference(chunk_text, document_type, in_schedule):
    """
    Scans a chunk's own text for the FIRST Article/Section/Schedule
    number it references.
    document_type: "Article" label only for the Constitution, else
    "Section" for the bare-numbered fallback.
    in_schedule: when True, the risky bare-number fallback is disabled
    -- numbered list items inside Schedules (counties, oath sections,
    legislation tables) are not Article/Section headers and must not
    be guessed as such. Explicit "Article N" / "Section N" references
    are still trusted even inside a Schedule.
    """
    match = ARTICLE_PATTERN.search(chunk_text)
    if match:
        kind = match.group(1).capitalize()
        number = match.group(2)
        return f"{kind} {number}"

    if in_schedule:
        return None

    bare_match = BARE_NUMBERED_PATTERN.search(chunk_text)
    if bare_match:
        label = "Article" if document_type == "constitution" else "Section"
        return f"{label} {bare_match.group(1)}"

    return None


def chunk_document(doc, splitter):
    """
    Takes one document entry from master_output.json and returns a
    list of chunk dictionaries ready for Stage 3 (embedding).
    """
    source_file = doc["source_file"]
    chapter = doc.get("chapter", "unknown")
    document_type = doc.get("document_type", "act")
    document_text = doc["content"]

    raw_chunks = splitter.split_text(document_text)

    clean_chunks = [
        c for c in raw_chunks
        if len(c.strip()) >= MIN_CHARS and not TOC_NOISE_PATTERN.search(c)
    ]
    total = len(clean_chunks)

    result = []
    last_seen_article = None  # carries forward across chunks in this document
    in_schedule = False       # once a Schedule heading is seen, stays True for the rest of this document

    skip_detection = document_type == "advisory_opinion"

    for i, chunk_text in enumerate(clean_chunks):
        cleaned = chunk_text.strip()

        if SCHEDULE_HEADING_PATTERN.search(cleaned):
            in_schedule = True

        if skip_detection:
            article_ref = None
        else:
            detected = detect_article_reference(cleaned, document_type, in_schedule)
            if detected:
                article_ref = detected
                last_seen_article = detected
            else:
                article_ref = last_seen_article

        chunk = {
            "chunk_id": f"{chapter}__{source_file}_chunk_{str(i).zfill(3)}",
            "text": cleaned,
            "metadata": {
                "source_file": source_file,
                "chapter": chapter,
                "document_type": document_type,
                "article_reference": article_ref,
                "chunk_index": i,
                "total_chunks": total,
                "word_count": len(cleaned.split()),
                "char_count": len(cleaned),
            },
        }
        result.append(chunk)

    return result


def run_chunking(input_file, output_file):
    print(f"Reading {input_file}...")
    with open(input_file, "r", encoding="utf-8") as f:
        documents = json.load(f)

    print(f"Found {len(documents)} documents to chunk.")

    splitter = create_splitter()
    all_chunks = []
    total_noise_filtered = 0
    chunks_with_article_ref = 0

    for doc in documents:
        source = doc["source_file"]
        word_count = doc["metadata"]["word_count"]
        print(f"\nChunking: {source} ({word_count} words)")

        raw_count = len(splitter.split_text(doc["content"]))
        chunks = chunk_document(doc, splitter)
        noise_filtered = raw_count - len(chunks)
        total_noise_filtered += noise_filtered

        with_ref = sum(1 for c in chunks if c["metadata"]["article_reference"])
        chunks_with_article_ref += with_ref

        all_chunks.extend(chunks)
        print(f"  -> {len(chunks)} chunks created, {with_ref} with article_reference detected")
        if noise_filtered > 0:
            print(f"  -> {noise_filtered} noise chunks filtered out")

    with open(output_file, "w", encoding="utf-8") as f:
        json.dump(all_chunks, f, ensure_ascii=False, indent=2)

    print(f"\n=== CHUNKING COMPLETE ===")
    print(f"Documents processed: {len(documents)}")
    print(f"Total chunks created: {len(all_chunks)}")
    print(f"Noise chunks removed: {total_noise_filtered}")
    print(f"Chunks with article_reference detected: {chunks_with_article_ref} ({chunks_with_article_ref * 100 // max(len(all_chunks), 1)}%)")
    print(f"Output: {output_file}")
    print(f"Average chunks per document: {len(all_chunks) // len(documents)}")
    print(f"\nStage 2 complete. Hand {output_file} to Stage 3.")


if __name__ == "__main__":
    run_chunking(INPUT_FILE, OUTPUT_FILE)