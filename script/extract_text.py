"""
KATIBAIQ — STAGE 1: TEXT EXTRACTION
Adapted from the Huduma Pipeline Stage 1 logic.

Difference from Huduma Stage 1:
- No router (standard/ vs complex/), no Tesseract, no Google Document AI.
  Every KatibaIQ source PDF was manually confirmed as clean digital text
  (selectable, not scanned) — so pdfplumber alone is the right tool.
- Walks knowledge/source/<chapter-folder>/*.pdf instead of a flat folder.
- Writes ONE JSON FILE PER DOCUMENT into knowledge/extracted/, not one
  giant master file — merge.py (written later, Stage 1 Phase 3 equivalent)
  combines them into data/master_output.json afterwards.
- Carries chapter + document_type metadata forward, since that's what
  Stage 4.5 (BM25 boosting) and the citation UI will rely on later.

USAGE:
    python script/extract_text.py            -> processes every PDF
    python script/extract_text.py --test      -> processes ONLY the
                                                  Constitution, for the
                                                  single-file quality check
"""

import os
import re
import sys
import json
import pdfplumber
from datetime import datetime

# ─── CONFIG ─────────────────────────────────────────────────────────
SOURCE_DIR = "knowledge/source"
OUTPUT_DIR = "knowledge/extracted"
LOG_FILE = "processing_log.txt"
# ──────────────────────────────────────────────────────────────────────

# Folder name -> document_type. Anything not listed defaults to "act".
DOCUMENT_TYPE_OVERRIDES = {
    "00-anchor": "constitution",
    "interpretive-advisory-opinions": "advisory_opinion",
}


def log(filename, chapter, status, error=""):
    """Appends one line to processing_log.txt for every file processed."""
    timestamp = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{timestamp}] | {filename} | {chapter} | {status}"
    if error:
        line += f" | ERROR: {error}"
    line += "\n"
    with open(LOG_FILE, "a", encoding="utf-8") as f:
        f.write(line)


def clean_text(text):
    """
    Fixes FORMATTING issues only — same rule as Huduma Stage 1.
    Does NOT fix wrong words. If extracted text looks garbled,
    that's a content problem to flag manually, not something this
    function should try to repair.
    """
    text = re.sub(r"\n{3,}", "\n\n", text)
    text = re.sub(r" {2,}", " ", text)
    return text.strip()


def extract_pdf(filepath):
    """
    Extracts text from a digital-text PDF using pdfplumber.
    All pages joined into one string with [Page N] markers,
    same convention as Huduma Stage 1.
    """
    full_text = ""
    page_count = 0
    with pdfplumber.open(filepath) as pdf:
        page_count = len(pdf.pages)
        for i, page in enumerate(pdf.pages):
            text = page.extract_text()
            if text:
                full_text += f"[Page {i + 1}]\n{text}\n\n"
    return full_text, page_count


def document_type_for(chapter_folder):
    return DOCUMENT_TYPE_OVERRIDES.get(chapter_folder, "act")


def process_file(filepath, filename, chapter_folder):
    """
    Processes one PDF, returns the JSON-ready record (or None on failure).
    """
    try:
        raw_text, page_count = extract_pdf(filepath)

        if not raw_text.strip():
            print(f"  -> EMPTY EXTRACTION — likely scanned, needs manual check")
            log(filename, chapter_folder, "EMPTY")
            return None

        text = clean_text(raw_text)
        source_file = filename.rsplit(".", 1)[0]

        record = {
            "source_file": source_file,
            "chapter": chapter_folder,
            "document_type": document_type_for(chapter_folder),
            "article_reference": None,  # populated later, at Stage 2 chunking
            "content": text,
            "metadata": {
                "page_count": page_count,
                "char_count": len(text),
                "word_count": len(text.split()),
                "extraction_method": "pdfplumber",
                "processed_at": datetime.now().isoformat(),
            },
        }

        print(f"  -> OK: {page_count} pages, {record['metadata']['word_count']} words")
        log(filename, chapter_folder, "SUCCESS")
        return record

    except Exception as error:
        print(f"  -> FAILED: {error}")
        log(filename, chapter_folder, "FAILED", str(error))
        return None


def process_all(test_mode=False):
    if not os.path.exists(SOURCE_DIR):
        print(f"Source folder not found: {SOURCE_DIR}")
        return

    os.makedirs(OUTPUT_DIR, exist_ok=True)

    chapter_folders = sorted(
        f for f in os.listdir(SOURCE_DIR)
        if os.path.isdir(os.path.join(SOURCE_DIR, f))
    )

    success_count, fail_count = 0, 0

    for chapter_folder in chapter_folders:
        chapter_path = os.path.join(SOURCE_DIR, chapter_folder)
        pdf_files = sorted(f for f in os.listdir(chapter_path) if f.lower().endswith(".pdf"))

        if not pdf_files:
            continue

        # In --test mode, only touch the Constitution (00-anchor)
        if test_mode and chapter_folder != "00-anchor":
            continue

        print(f"\n=== {chapter_folder} ({len(pdf_files)} file(s)) ===")

        for filename in pdf_files:
            filepath = os.path.join(chapter_path, filename)
            print(f"\nProcessing: {filename}")

            record = process_file(filepath, filename, chapter_folder)

            if record is None:
                fail_count += 1
                continue

            out_name = record["source_file"] + ".json"
            out_chapter_dir = os.path.join(OUTPUT_DIR, chapter_folder)
            os.makedirs(out_chapter_dir, exist_ok=True)
            out_path = os.path.join(out_chapter_dir, out_name)

            with open(out_path, "w", encoding="utf-8") as f:
                json.dump(record, f, ensure_ascii=False, indent=2)

            print(f"  -> Saved: {out_chapter_dir}/{out_name}")
            success_count += 1

    print(f"\n=== COMPLETE === Success: {success_count}  Failed/Empty: {fail_count}")
    if test_mode:
        print("Test mode — only the Constitution was processed.")
        print("Open the output JSON and read it before running the full batch.")
    else:
        print("Next: spot-check 3-5 JSON files in knowledge/extracted/, then run merge.py")


if __name__ == "__main__":
    test_mode = "--test" in sys.argv
    process_all(test_mode=test_mode)