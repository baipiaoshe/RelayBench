#!/usr/bin/env python3
"""Offline EvalScope -> RelayBench static JSON question bank exporter.

Supports two export profiles:
- standard02 (default, high-discrimination 2025/2026 frontier suite):
    gsm8k axis  -> AIME-2025 + MATH-500 (Level 4 & Level 5)
    arc axis    -> GPQA-Diamond + ARC-Challenge (zero ARC-Easy)
    mmlu axis   -> MMLU-Pro (10-option A-J across 14 disciplines)
    ceval axis  -> C-Eval high-difficulty university & professional subsets
    ifeval axis -> Multi-constraint (2-4 rules) verifiable IFEval
- standard01 (legacy classic suite: gsm8k, mmlu, ceval, arc, ifeval)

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

HARD_CEVAL_SUBSETS = [
    "advanced_mathematics",
    "discrete_mathematics",
    "probability_and_statistics",
    "college_physics",
    "college_chemistry",
    "computer_architecture",
    "operating_system",
    "computer_network",
    "law",
    "clinical_medicine",
    "physician",
    "logic",
]

LEGACY_MMLU_SUBSETS = [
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

CLEAN_MATH_ANSWER_RE = re.compile(
    r"^[+-]?(?:"
    r"\d+(?:,\d{3})*(?:\.\d+)?%?"
    r"|\d+/\d+"
    r"|\\[dt]?frac\{[^{}]+\}\{[^{}]+\}"
    r"|(?:\d+)?\\sqrt\{?[0-9]+\}?"
    r"|(?:\d+)?\\pi"
    r"|\\[dt]?frac\{(?:\d+)?\\sqrt\{?[0-9]+\}?\}\{[0-9]+\}"
    r"|\\[dt]?frac\{(?:\d+)?\\pi\}\{[0-9]+\}"
    r")$"
)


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


def normalize_math_target(raw: Any) -> str | None:
    s = str(raw or "").strip()
    m = re.search(r"####\s*([^\n]+)", s)
    if m:
        s = m.group(1).strip()
    s = s.strip("$").replace("{,}", ",").replace("\\,", "").replace(" ", "")
    s = re.sub(r"\\sqrt([0-9])", r"\\sqrt{\1}", s)
    if not s or not CLEAN_MATH_ANSWER_RE.match(s):
        return None
    return s.replace(",", "")


def build_ifeval_spec(instruction_ids: list[str], kwargs_list: list[dict[str, Any]]) -> dict[str, Any] | None:
    """Translate verifiable Google/EvalScope IFEval constraints into pure-JS ifeval_constraints."""
    spec: dict[str, Any] = {}
    for inst_id, kw in zip(instruction_ids or [], kwargs_list or []):
        kw = kw or {}
        if inst_id == "detectable_format:json_format":
            spec["json_valid"] = True
        elif inst_id == "punctuation:no_comma":
            spec["no_comma"] = True
        elif inst_id == "startend:quotation":
            spec["wrap_double_quotes"] = True
        elif inst_id == "detectable_format:title":
            spec["title_wrapped"] = True
        elif inst_id == "detectable_format:number_highlighted_sections" and kw.get("num_highlights"):
            spec["min_highlighted_sections"] = max(
                spec.get("min_highlighted_sections", 0), int(kw["num_highlights"])
            )
        elif inst_id == "detectable_content:number_placeholders" and kw.get("num_placeholders"):
            spec["min_placeholders"] = max(
                spec.get("min_placeholders", 0), int(kw["num_placeholders"])
            )
        elif inst_id == "detectable_content:postscript" and kw.get("postscript_marker"):
            spec["postscript_marker"] = str(kw["postscript_marker"])
        elif inst_id == "detectable_format:multiple_sections" and kw.get("num_sections"):
            spec["multiple_sections"] = {
                "splitter": str(kw.get("section_spliter") or "SECTION"),
                "num_sections": int(kw["num_sections"]),
            }
        elif inst_id == "length_constraints:number_paragraphs" and kw.get("num_paragraphs"):
            spec["exact_paragraphs"] = int(kw["num_paragraphs"])
            spec["paragraph_divider"] = "***"
        elif inst_id == "length_constraints:number_sentences" and kw.get("num_sentences"):
            rel = str(kw.get("relation") or "").lower()
            n = int(kw["num_sentences"])
            if "at least" in rel:
                spec["min_sentences"] = max(spec.get("min_sentences", 0), n)
            elif "less than" in rel:
                spec["max_sentences"] = min(spec.get("max_sentences", n), max(1, n - 1))
            else:
                spec["min_sentences"] = n
                spec["max_sentences"] = n
        elif inst_id == "keywords:forbidden_words" and kw.get("forbidden_words"):
            spec.setdefault("forbidden_words", []).extend(kw["forbidden_words"])
        elif inst_id == "keywords:existence" and kw.get("keywords"):
            spec.setdefault("must_include", []).extend(kw["keywords"])
        elif inst_id == "keywords:frequency" and kw.get("keyword") and kw.get("frequency"):
            spec.setdefault("keyword_freq", []).append(
                {
                    "keyword": str(kw["keyword"]),
                    "relation": str(kw.get("relation") or "at least"),
                    "frequency": int(kw["frequency"]),
                }
            )
        elif inst_id == "keywords:letter_frequency" and kw.get("letter") and kw.get("let_frequency"):
            spec.setdefault("letter_freq", []).append(
                {
                    "letter": str(kw["letter"]),
                    "relation": str(kw.get("let_relation") or "at least"),
                    "frequency": int(kw["let_frequency"]),
                }
            )
        elif inst_id == "change_case:english_capital":
            spec["uppercase_only"] = True
        elif inst_id == "change_case:english_lowercase":
            spec["lowercase_only"] = True
        elif inst_id == "change_case:capital_word_frequency" and kw.get("capital_frequency"):
            spec["capital_word_freq"] = {
                "relation": str(kw.get("capital_relation") or "at least"),
                "frequency": int(kw["capital_frequency"]),
            }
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
            # Skip prompts containing non-deterministic or language-detector constraints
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


def load_evalscope_rows(ds: str, ds_args: dict[str, Any] | None = None) -> list[tuple[str, int, dict[str, Any]]]:
    from evalscope.api.registry import get_benchmark
    from evalscope.config import TaskConfig

    cfg = TaskConfig(datasets=[ds], dataset_args={ds: ds_args} if ds_args else {})
    bench = get_benchmark(ds, config=cfg)
    data_dict = bench.load_dataset()
    out: list[tuple[str, int, dict[str, Any]]] = []
    for subset, samples in data_dict.items():
        for idx, sample in enumerate(samples):
            row = sample.model_dump() if hasattr(sample, "model_dump") else dict(sample)
            out.append((str(subset), idx, row))
    return out


def export_standard02_pools(seed: int) -> dict[str, list[dict[str, Any]]]:
    """Build token-efficient, high-discrimination Standard 02 pools across all 5 dimensions."""
    rng = random.Random(seed)
    pools: dict[str, list[dict[str, Any]]] = {}

    # 1. Math Reasoning (dataset key 'gsm8k', weight 15%):
    #    Low-token balance: ~10% AIME-2025 + ~90% MATH-500 (Level 4 & 5)
    aime_items: list[dict[str, Any]] = []
    for subset, idx, row in load_evalscope_rows("aime25"):
        prompt = extract_prompt_text(row.get("input"))
        ans = normalize_math_target(row.get("target"))
        if prompt and ans:
            aime_items.append(
                make_item("gsm8k", f"aime25#{idx:04d}", prompt, "math_last_number", ans, {"source": "aime25", "subset": subset})
            )
    math500_hard: list[dict[str, Any]] = []
    for subset, idx, row in load_evalscope_rows("math_500"):
        if subset not in ("Level 4", "Level 5"):
            continue
        prompt = extract_prompt_text(row.get("input"))
        ans = normalize_math_target(row.get("target"))
        if prompt and ans:
            math500_hard.append(
                make_item("gsm8k", f"math500#{subset.replace(' ', '')}#{idx:04d}", prompt, "math_last_number", ans, {"source": "math_500", "subset": subset})
            )
    rng.shuffle(aime_items)
    rng.shuffle(math500_hard)
    # Public (first 80): 8 AIME-25 + 72 MATH-500; Private (next 45): 6 AIME-25 + 39 MATH-500
    pools["gsm8k"] = aime_items[:8] + math500_hard[:72] + aime_items[8:14] + math500_hard[72:]

    # Load SuperGPQA (26k+ graduate/PhD 10-option A-J across 72 specialized fields)
    sci_disciplines = {"Science", "Engineering", "Medicine", "Agronomy"}
    sgpqa_sci_by_field: dict[str, list[dict[str, Any]]] = {}
    sgpqa_gen_by_field: dict[str, list[dict[str, Any]]] = {}
    for subset, idx, row in load_evalscope_rows("super_gpqa", {"few_shot_num": 0}):
        prompt = extract_prompt_text(row.get("input"))
        ans = str(row.get("target") or "").strip().upper()
        if not prompt or len(ans) != 1 or not ("A" <= ans <= "J"):
            continue
        meta = row.get("metadata") or {}
        disc = str(meta.get("discipline") or "")
        field = str(meta.get("field") or subset)
        if disc in sci_disciplines:
            sgpqa_sci_by_field.setdefault(field, []).append(
                make_item(
                    "arc",
                    f"super_gpqa_sci#{field.replace(' ', '_')[:28]}#{idx:05d}",
                    prompt,
                    "mcq_letter",
                    ans,
                    {"source": "super_gpqa", "discipline": disc, "subset": field, "choices": "ABCDEFGHIJ"},
                )
            )
        else:
            sgpqa_gen_by_field.setdefault(field, []).append(
                make_item(
                    "mmlu",
                    f"super_gpqa_gen#{field.replace(' ', '_')[:28]}#{idx:05d}",
                    prompt,
                    "mcq_letter",
                    ans,
                    {"source": "super_gpqa", "discipline": disc, "subset": field, "choices": "ABCDEFGHIJ"},
                )
            )

    def balanced_draw(by_field: dict[str, list[dict[str, Any]]], max_n: int) -> list[dict[str, Any]]:
        for arr in by_field.values():
            rng.shuffle(arr)
        fkeys = list(by_field.keys())
        rng.shuffle(fkeys)
        out: list[dict[str, Any]] = []
        while len(out) < max_n:
            progressed = False
            for fk in fkeys:
                if by_field[fk] and len(out) < max_n:
                    out.append(by_field[fk].pop())
                    progressed = True
            if not progressed:
                break
        return out

    sgpqa_sci = balanced_draw(sgpqa_sci_by_field, 140)
    sgpqa_gen = balanced_draw(sgpqa_gen_by_field, 120)

    # 2. Scientific Reasoning (dataset key 'arc', weight 20%):
    #    62 SuperGPQA (STEM/Med/Eng 10-option) + 10 GPQA-Diamond + 8 ARC-Challenge (public)
    #    35 SuperGPQA + 6 GPQA-Diamond + 4 ARC-Challenge (private)
    gpqa_items: list[dict[str, Any]] = []
    for subset, idx, row in load_evalscope_rows("gpqa_diamond"):
        prompt = extract_prompt_text(row.get("input"))
        ans = str(row.get("target") or "").strip().upper()
        if prompt and ans in ("A", "B", "C", "D"):
            gpqa_items.append(
                make_item("arc", f"gpqa_diamond#{idx:04d}", prompt, "mcq_letter", ans, {"source": "gpqa_diamond", "subset": subset, "choices": "ABCD"})
            )
    arc_c_items: list[dict[str, Any]] = []
    for subset, idx, row in load_evalscope_rows("arc", {"subset_list": ["ARC-Challenge"], "few_shot_num": 0}):
        prompt = extract_prompt_text(row.get("input"))
        ans = str(row.get("target") or "").strip().upper()
        if prompt and ans in ("A", "B", "C", "D"):
            arc_c_items.append(
                make_item("arc", f"arc#ARC-Challenge#{idx:04d}", prompt, "mcq_letter", ans, {"source": "arc_challenge", "subset": subset, "choices": "ABCD"})
            )
    rng.shuffle(gpqa_items)
    rng.shuffle(arc_c_items)
    pools["arc"] = (
        sgpqa_sci[:62] + gpqa_items[:10] + arc_c_items[:8]
        + sgpqa_sci[62:97] + gpqa_items[10:16] + arc_c_items[8:12]
    )

    # 3. Broad Knowledge (dataset key 'mmlu', weight 20%):
    #    48 SuperGPQA (Humanities/Law/Econ/Social 10-option) + 32 MMLU-Pro (10-option) (public)
    #    27 SuperGPQA + 18 MMLU-Pro (private)
    by_sub: dict[str, list[dict[str, Any]]] = {}
    for subset, idx, row in load_evalscope_rows("mmlu_pro", {"few_shot_num": 0}):
        prompt = extract_prompt_text(row.get("input"))
        ans = str(row.get("target") or "").strip().upper()
        if prompt and len(ans) == 1 and "A" <= ans <= "J":
            by_sub.setdefault(subset, []).append(
                make_item("mmlu", f"mmlu_pro#{subset.replace(' ', '_')}#{idx:04d}", prompt, "mcq_letter", ans, {"source": "mmlu_pro", "subset": subset, "choices": "ABCDEFGHIJ"})
            )
    mmlu_pro_balanced = balanced_draw(by_sub, 100)
    pools["mmlu"] = sgpqa_gen[:48] + mmlu_pro_balanced[:32] + sgpqa_gen[48:75] + mmlu_pro_balanced[32:50]

    # 4. Chinese High-Difficulty (dataset key 'ceval', weight 20%): 12 hardest university/professional subsets
    ceval_items: list[dict[str, Any]] = []
    for subset, idx, row in load_evalscope_rows("ceval", {"subset_list": HARD_CEVAL_SUBSETS, "few_shot_num": 0}):
        prompt = extract_prompt_text(row.get("input"))
        ans = str(row.get("target") or "").strip().upper()
        if prompt and ans in ("A", "B", "C", "D"):
            ceval_items.append(
                make_item("ceval", f"ceval#{subset}#{idx:04d}", prompt, "mcq_letter", ans, {"source": "ceval_hard", "subset": subset, "choices": "ABCD"})
            )
    rng.shuffle(ceval_items)
    pools["ceval"] = ceval_items

    # 5. Strict Multi-Constraint Instruction Following (dataset key 'ifeval', weight 25%):
    #    Strictly prioritize 3-4 compound constraints first, then 2 constraints (ZERO 1-constraint prompts!)
    from modelscope.msdatasets import MsDataset

    ds = MsDataset.load("opencompass/ifeval", split="train")
    hard_3plus: list[dict[str, Any]] = []
    multi_2: list[dict[str, Any]] = []
    for idx, row in enumerate(ds):
        prompt = str(row.get("prompt") or "").strip()
        ids = list(row.get("instruction_id_list") or [])
        kwargs_list = row.get("kwargs") or []
        if not prompt or len(ids) < 2:
            continue
        spec = build_ifeval_spec(ids, kwargs_list)
        if not spec:
            continue
        ans_str = json.dumps(spec, ensure_ascii=False, separators=(",", ":"))
        item = make_item(
            "ifeval",
            f"ifeval#{row.get('key', idx)}",
            prompt,
            "ifeval_constraints",
            ans_str,
            {"source": f"ifeval_{len(ids)}c", "subset": "default", "instructions": ids, "constraint_count": len(ids)},
        )
        if len(ids) >= 3:
            hard_3plus.append(item)
        else:
            multi_2.append(item)
    rng.shuffle(hard_3plus)
    rng.shuffle(multi_2)
    print(f"IFEval strict multi-constraint pools: 3-4 constraints={len(hard_3plus)}, 2 constraints={len(multi_2)}", file=sys.stderr)
    # Interleave 3-4 constraint prompts across both public (first 80) and private (next 45)
    pub_3 = hard_3plus[: (len(hard_3plus) * 2) // 3]
    priv_3 = hard_3plus[(len(hard_3plus) * 2) // 3 :]
    need_pub_2 = max(0, 80 - len(pub_3))
    pools["ifeval"] = pub_3 + multi_2[:need_pub_2] + priv_3 + multi_2[need_pub_2:]

    return pools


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
    parser = argparse.ArgumentParser(description="Export EvalScope Standard 02 high-difficulty datasets into RelayBench JSON banks.")
    parser.add_argument("--limit", type=int, default=80, help="Public items per axis (default 80 -> 400 total)")
    parser.add_argument("--private-limit", type=int, default=40, help="Private anti-cheat items per axis (default 40 -> 200 total)")
    parser.add_argument("--seed", type=int, default=2026, help="Random seed")
    parser.add_argument("--output", default="data/question_bank.json", help="Public bank JSON path")
    parser.add_argument("--private-output", default="", help="Optional private bank JSON path (strictly disjoint from public)")
    parser.add_argument("--preserve-canaries", default="", help="Optional existing private bank path to preserve canary items from")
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

    pools = export_standard02_pools(args.seed)
    public_items: list[dict[str, Any]] = []
    private_items: list[dict[str, Any]] = []
    public_hashes: set[str] = set()

    for ds_key in ("gsm8k", "arc", "mmlu", "ceval", "ifeval"):
        pool = pools.get(ds_key, [])
        pub_slice = pool[: args.limit]
        for it in pub_slice:
            it["visibility"] = "public"
            public_items.append(it)
            public_hashes.add(it["sha256"])

        priv_candidates = [it for it in pool[args.limit :] if it["sha256"] not in public_hashes]
        for it in priv_candidates[: args.private_limit]:
            it["visibility"] = "private"
            private_items.append(it)

    if args.preserve_canaries:
        cp = Path(args.preserve_canaries)
        if cp.exists():
            raw = json.loads(cp.read_text(encoding="utf-8"))
            old_items = raw.get("items", []) if isinstance(raw, dict) else raw
            for it in old_items:
                if (it.get("meta") or {}).get("subset") == "canary" and it.get("sha256") not in public_hashes:
                    it["visibility"] = "private"
                    private_items.append(it)

    pub_unique, pub_skip = deduplicate_items(public_items)
    pub_archive = {
        "type": "question_bank",
        "visibility": "public",
        "version": "evalscope-1.15.1-standard02",
        "count": len(pub_unique),
        "items": pub_unique,
    }
    out_path = Path(args.output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(pub_archive, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(f"Wrote {len(pub_unique)} public items to {out_path} ({pub_skip} duplicates skipped)")
    validate_bank(out_path)

    if args.private_output:
        priv_unique, priv_skip = deduplicate_items(private_items)
        # Double-check strict disjointness from public bank
        pub_h = {x["sha256"] for x in pub_unique}
        priv_unique = [x for x in priv_unique if x["sha256"] not in pub_h]
        priv_archive = {
            "type": "question_bank",
            "visibility": "private",
            "version": "evalscope-1.15.1-standard02-private",
            "count": len(priv_unique),
            "items": priv_unique,
        }
        p_out = Path(args.private_output)
        p_out.parent.mkdir(parents=True, exist_ok=True)
        p_out.write_text(json.dumps(priv_archive, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        print(f"Wrote {len(priv_unique)} private items to {p_out} ({priv_skip} duplicates skipped)")
        validate_bank(p_out)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
