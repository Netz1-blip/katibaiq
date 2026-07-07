"""
KATIBAIQ — STAGE 1, PHASE 3: MERGE
Adapted from the Huduma Pipeline merge.py logic.

Walks knowledge/extracted/<chapter>/*.json (the output of extract_text.py)
and combines all of them into one file: data/master_output.json — the
Stage 1 -> Stage 2 handoff file.

ALSO FIXES the double-extension naming issue from extraction
(e.g. "marriage-act-2014.pdf" -> "marriage-act-2014") automatically,
so there's no need to go back and rename any source PDFs by hand.

USAGE:
    python script/merge.py
"""

import os
import re
import json
from datetime import datetime

EXTRACTED_DIR = "knowledge/extracted"
OUTPUT_FILE = "data/master_output.json"


def clean_source_file(name):
    """
    Strips any trailing '.pdf' (case-insensitive), repeatedly, in case
    of double extensions like 'marriage-act-2014.pdf.pdf' -> 'marriage-act-2014'.
    Also strips a trailing '.json' just in case, for safety.
    """
    name = re.sub(r"\.json$", "", name, flags=re.IGNORECASE)
    while re.search(r"\.pdf$", name, flags=re.IGNORECASE):
        name = re.sub(r"\.pdf$", "", name, flags=re.IGNORECASE)
    return name


def merge_to_json(extracted_dir, output_file):
    if not os.path.exists(extracted_dir):
        print(f"Extracted folder not found: {extracted_dir}")
        return

    chapter_folders = sorted(
        f for f in os.listdir(extracted_dir)
        if os.path.isdir(os.path.join(extracted_dir, f))
    )

    if not chapter_folders:
        print("No chapter folders found. Run extract_text.py first.")
        return

    print(f"Merging from {len(chapter_folders)} chapter folder(s)...")
    records = []
    skipped = 0

    for chapter_folder in chapter_folders:
        chapter_path = os.path.join(extracted_dir, chapter_folder)
        json_files = sorted(f for f in os.listdir(chapter_path) if f.endswith(".json"))

        for filename in json_files:
            filepath = os.path.join(chapter_path, filename)

            with open(filepath, "r", encoding="utf-8") as f:
                record = json.load(f)

            content = record.get("content", "")

            # Skip records with suspiciously short content -- likely a failed extraction
            if len(content.strip()) < 50:
                print(f"  SKIPPED (too short): {chapter_folder}/{filename}")
                skipped += 1
                continue

            # Fix the naming issue here, regardless of what extract_text.py wrote
            original_source = record.get("source_file", filename)
            cleaned_source = clean_source_file(original_source)
            record["source_file"] = cleaned_source

            if original_source != cleaned_source:
                print(f"  Renamed: {original_source} -> {cleaned_source}")

            records.append(record)
            word_count = record.get("metadata", {}).get("word_count", 0)
            print(f"  Added: {cleaned_source} ({word_count} words)")

    os.makedirs(os.path.dirname(output_file), exist_ok=True)
    with open(output_file, "w", encoding="utf-8") as f:
        json.dump(records, f, ensure_ascii=False, indent=2)

    total_words = sum(r.get("metadata", {}).get("word_count", 0) for r in records)
    chapters_represented = sorted(set(r["chapter"] for r in records))

    print(f"\n=== MERGE COMPLETE ===")
    print(f"Documents merged: {len(records)}")
    print(f"Skipped: {skipped}")
    print(f"Chapters represented: {len(chapters_represented)}")
    print(f"Total words: {total_words:,}")
    print(f"Output: {output_file}")
    print(f"Merged at: {datetime.now().isoformat()}")
    print("\nStage 1 complete. Hand master_output.json to Stage 2.")


if __name__ == "__main__":
    merge_to_json(EXTRACTED_DIR, OUTPUT_FILE)