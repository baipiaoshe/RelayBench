#!/usr/bin/env python3
"""Offline EvalScope -> RelayBench static JSON question bank exporter.

Exports official EvalScope datasets (gsm8k, mmlu, ceval, arc, ifeval) into a
static JSON archive with deterministic per-question SHA-256 content hashes for
idempotent deduplicated import into RelayBench (SQLite / Cloudflare D1).

Canonical SHA-256 formula (identical in Python, Node.js, and Cloudflare Workers):
    sha256(utf8(f"{dataset}\\0{prompt.strip()}\\0{scorer}\\0{answer_str}"))
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
import re
import sys
from pathlib import Path
from typing import Any

VALID_SCORERS = {
    "mcq_letter",
    "math_last_number",
    "ifeval_constraints",
    "exact_match",
    "regex_match",
}

DEFAULT_MMLU_SUBSETS = [
    "computer_security",
    "college_computer_science",
    "college_mathematics",
    "machine_learning",
    "abstract_algebra",
    "college_physics",
    "college_biology",
    "econometrics",
    "formal_logic",
    "world_religions",
]

DEFAULT_CEVAL_SUBSETS = [
    "computer_network",
    "operating_system",
    "computer_architecture",
    "college_programming",
    "college_physics",
    "discrete_mathematics",
    "advanced_mathematics",
    "high_school_physics",
    "high_school_history",
    "chinese_language_and_literature",
]


def compute_question_sha256(dataset: str, prompt: str, scorer: str, answer: Any) -> str:
    ans_str = answer if isinstance(answer, str) else json.dumps(answer, ensure_ascii=False, separators=(",", ":"))
    payload = f"{dataset.strip()}\0{prompt.strip()}\0{scorer.strip()}\0{ans_str}".encode("utf-8")
    return hashlib.sha256(payload).hexdigest()


def extract_prompt_text(raw_input: Any) -> str:
    if isinstance(raw_input, str):
        return raw_input.strip()
    if isinstance(raw_input, list):
        parts: list[str] = []
        for msg in raw_input:
            if isinstance(msg, dict):
                content = msg.get("content")
                if isinstance(content, str) and content.strip():
                    parts.append(content.strip())
                elif isinstance(content, list):
                    for block in content:
                        if isinstance(block, dict) and isinstance(block.get("text"), str):
                            parts.append(block["text"].strip())
        return "\n\n".join(parts).strip()
    return ""


def extract_gsm8k_answer(raw: Any) -> str:
    s = str(raw or "").strip()
    m = re.search(r"####\s*([^\n]+)", s)
    return (m.group(1) if m else s).strip().replace(",", "")


def build_ifeval_spec(instruction_ids: list[str], kwargs_list: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Translate verifiable IFEval instruction specs into RelayBench's pure-JS ifeval_constraints."""
    spec: dict[str, Any] = {}
    for inst_id, kw in zip(instruction_ids or [], kwargs_list or []):
        kw = kw or {}
        if inst_id == "detectable_format:json_format":
            spec["json_valid"] = True
        elif inst_id == "keywords:forbidden_words" and kw.get("forbidden_words"):
            spec.setdefault("forbidden_words", []).extend(kw["forbidden_words"])
        elif inst_id == "keywords:existence" and kw.get("keywords"):
            spec.setdefault("must_include", []).extend(kw["keywords"])
        elif inst_id == "change_case:english_capital":
            spec["uppercase_only"] = True
        elif inst_id == "change_case:english_lowercase":
            spec["lowercase_only"] = True
        elif inst_id == "startend:end_checker" and kw.get("end_phrase"):
            spec["ends_with"] = str(kw["end_phrase"])
        elif inst_id == "length_constraints:number_words" and kw.get("num_words"):
            rel = str(kw.get("relation") or "").lower()
            n = int(kw["num_words"])
            if "at least" in rel:
                spec["min_words"] = max(spec.get("min_words", 0), n)
            elif "less than" in rel:
                spec["max_words"] = min(spec.get("max_words", n), max(1, n - 1))
        elif inst_id == "detectable_format:number_bullet_lists" and kw.get("num_bullets"):
            spec["bullet_count"] = int(kw["num_bullets"])
        else:
            # Skip samples containing constraints our pure-JS scorer does not evaluate faithfully
            return None
    return spec or None


def make_item(
    dataset: str,
    sample_id: str,
    prompt: str,
    scorer: str,
    answer: str,
    meta: dict[str, Any],
    visibility: str = "public",
) -> dict[str, Any]:
    return {
        "dataset": dataset,
        "sample_id": sample_id,
        "visibility": visibility,
        "sha256": compute_question_sha256(dataset, prompt, scorer, answer),
        "prompt": prompt.strip(),
        "scorer": scorer,
        "answer": answer,
        "meta": meta,
    }


def export_evalscope_standard(dataset: str, limit: int, seed: int) -> list[dict[str, Any]]:
    from evalscope.api.registry import get_benchmark
    from evalscope.config import TaskConfig

    ds = dataset.lower()
    ds_args: dict[str, Any] = {"few_shot_num": 0}
    if ds == "mmlu":
        ds_args["subset_list"] = DEFAULT_MMLU_SUBSETS
    elif ds == "ceval":
        ds_args["subset_list"] = DEFAULT_CEVAL_SUBSETS
    elif ds == "arc":
        ds_args["subset_list"] = ["ARC-Challenge", "ARC-Easy"]
    elif ds == "gsm8k":
        ds_args["subset_list"] = ["main"]

    cfg = TaskConfig(datasets=[ds], dataset_args={ds: ds_args})
    bench = get_benchmark(ds, config=cfg)
    data_dict = bench.load_dataset()

    collected: list[dict[str, Any]] = []
    for subset, samples in data_dict.items():
        for idx, sample in enumerate(samples):
            row = sample.model_dump() if hasattr(sample, "model_dump") else dict(sample)
            prompt = extract_prompt_text(row.get("input"))
            target = row.get("target")
            if not prompt or target is None:
                continue

            if ds == "gsm8k":
                ans = extract_gsm8k_answer(target)
                if not ans:
                    continue
                sid = f"gsm8k#{subset}#{idx:04d}"
                collected.append(
                    make_item("gsm8k", sid, prompt, "math_last_number", ans, {"subset": str(subset)})
                )
            elif ds in ("mmlu", "ceval", "arc"):
                ans = str(target).strip().upper()
                if ans not in ("A", "B", "C", "D"):
                    continue
                sid = f"{ds}#{subset}#{idx:04d}"
                collected.append(
                    make_item(ds, sid, prompt, "mcq_letter", ans, {"subset": str(subset), "choices": "ABCD"})
                )

    rng = random.Random(seed)
    rng.shuffle(collected)
    return collected[:limit] if limit > 0 else collected


def export_ifeval_dataset(limit: int, seed: int) -> list[dict[str, Any]]:
    """Load opencompass/ifeval directly via ModelScope/datasets (no langdetect dependency needed)."""
    from modelscope.msdatasets import MsDataset

    ds = MsDataset.load("opencompass/ifeval", split="train")
    collected: list[dict[str, Any]] = []
    for idx, row in enumerate(ds):
        prompt = str(row.get("prompt") or "").strip()
        ids = row.get("instruction_id_list") or []
        kwargs_list = row.get("kwargs") or []
        if not prompt or not ids:
            continue
        spec = build_ifeval_spec(ids, kwargs_list)
        if not spec:
            continue
        ans_str = json.dumps(spec, ensure_ascii=False, separators=(",", ":"))
        sid = f"ifeval#{row.get('key', idx)}"
        collected.append(
            make_item(
                "ifeval",
                sid,
                prompt,
                "ifeval_constraints",
                ans_str,
                {"subset": "default", "instructions": list(ids)},
            )
        )

    rng = random.Random(seed)
    rng.shuffle(collected)
    return collected[:limit] if limit > 0 else collected


def deduplicate_items(items: list[dict[str, Any]]) -> tuple[list[dict[str, Any]], int]:
    seen_hashes: set[str] = set()
    seen_ids: set[str] = set()
    unique: list[dict[str, Any]] = []
    skipped = 0
    for item in items:
        h = compute_question_sha256(item["dataset"], item["prompt"], item["scorer"], item["answer"])
        item["sha256"] = h
        if h in seen_hashes or item["sample_id"] in seen_ids:
            skipped += 1
            continue
        seen_hashes.add(h)
        seen_ids.add(item["sample_id"])
        unique.append(item)
    return unique, skipped


def validate_bank(path: Path) -> int:
    data = json.loads(path.read_text(encoding="utf-8"))
    items = data.get("items") if isinstance(data, dict) else data
    if not isinstance(items, list) or not items:
        raise ValueError("Question bank must be a non-empty JSON list or {items: [...]}")
    seen_ids: set[str] = set()
    seen_hashes: set[str] = set()
    by_ds: dict[str, int] = {}
    for i, item in enumerate(items):
        for field in ("dataset", "sample_id", "prompt", "scorer", "answer", "sha256"):
            if not item.get(field):
                raise ValueError(f"Item #{i} missing required field '{field}'")
        if item["scorer"] not in VALID_SCORERS:
            raise ValueError(f"Item #{i} has unsupported scorer '{item['scorer']}'")
        expected_hash = compute_question_sha256(
            item["dataset"], item["prompt"], item["scorer"], item["answer"]
        )
        if item["sha256"] != expected_hash:
            raise ValueError(f"Item #{i} ({item['sample_id']}) sha256 mismatch")
        if item["sample_id"] in seen_ids:
            raise ValueError(f"Duplicate sample_id '{item['sample_id']}'")
        if item["sha256"] in seen_hashes:
            raise ValueError(f"Duplicate sha256 '{item['sha256']}'")
        seen_ids.add(item["sample_id"])
        seen_hashes.add(item["sha256"])
        by_ds[item["dataset"]] = by_ds.get(item["dataset"], 0) + 1
    print(f"Valid question bank ({path.name}): {len(items)} items -> {json.dumps(by_ds, ensure_ascii=False)}")
    return len(items)


def main() -> int:
    parser = argparse.ArgumentParser(description="Export EvalScope datasets into RelayBench static JSON bank with SHA-256.")
    parser.add_argument("--datasets", default="gsm8k,mmlu,ceval,arc,ifeval", help="Comma-separated dataset names")
    parser.add_argument("--limit", type=int, default=80, help="Max samples per dataset (0 = all)")
    parser.add_argument("--seed", type=int, default=42, help="Random seed")
    parser.add_argument("--output", default="data/question_bank.json", help="Output JSON archive path")
    parser.add_argument("--validate", help="Validate an existing bank JSON file (including SHA-256 integrity)")
    parser.add_argument("--rehash", help="Compute/refresh sha256 and deduplicate an existing JSON bank in place")
    args = parser.parse_args()

    if args.validate:
        validate_bank(Path(args.validate))
        return 0

    if args.rehash:
        p = Path(args.rehash)
        raw = json.loads(p.read_text(encoding="utf-8"))
        is_obj = isinstance(raw, dict)
        items = raw.get("items", []) if is_obj else raw
        unique, skipped = deduplicate_items(items)
        out = {**raw, "items": unique} if is_obj else unique
        p.write_text(json.dumps(out, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"Rehashed {p}: {len(unique)} unique items ({skipped} duplicates removed)")
        validate_bank(p)
        return 0

    ds_list = [d.strip().lower() for d in args.datasets.split(",") if d.strip()]
    exported: list[dict[str, Any]] = []
    for ds_name in ds_list:
        if ds_name == "ifeval":
            try:
                items = export_ifeval_dataset(args.limit, args.seed)
                print(f"Exported ifeval: {len(items)} items", file=sys.stderr)
                exported.extend(items)
            except Exception as exc:
                print(f"Warning: failed to export ifeval ({exc}); skipping", file=sys.stderr)
        else:
            items = export_evalscope_standard(ds_name, args.limit, args.seed)
            print(f"Exported {ds_name}: {len(items)} items", file=sys.stderr)
            exported.extend(items)

    unique, skipped = deduplicate_items(exported)
    archive = {
        "type": "question_bank",
        "visibility": "public",
        "version": "evalscope-1.15.1",
        "count": len(unique),
        "items": unique,
    }
    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(archive, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {out_path}: {len(unique)} unique items ({skipped} duplicates skipped)")
    validate_bank(out_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())
