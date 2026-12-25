// Pure ESM JS EvalScope-compatible scorers (isomorphic: Node.js, Cloudflare Workers, Browser)

function normalizeWhitespace(s) {
  return String(s ?? "").replace(/\r\n/g, "\n").trim();
}

function stripLatexWrappers(raw) {
  let s = String(raw ?? "").trim();
  s = s.replace(/^\$+|\$+$/g, "").trim();
  s = s.replace(/^\\\(|\\\)$/g, "").trim();
  s = s.replace(/^\\\[|\\\]$/g, "").trim();
  s = s.replace(/\\text\{([^}]*)\}/g, "$1");
  s = s.replace(/\\mathrm\{([^}]*)\}/g, "$1");
  s = s.replace(/\\left|\\right/g, "");
  s = s.replace(/\\,/g, "").replace(/\s+/g, " ").trim();
  return s;
}

function extractLastBoxed(text) {
  const idx = text.lastIndexOf("\\boxed{");
  if (idx < 0) return null;
  let depth = 0;
  let start = idx + 7;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      if (depth === 0) return text.slice(start, i);
      depth--;
    }
  }
  return null;
}

export function parseMathNumber(raw) {
  if (raw == null) return null;
  let s = stripLatexWrappers(raw);
  if (!s) return null;

  // Handle \frac{a}{b} or \dfrac{a}{b}
  const fracLatex = s.match(/^[+-]?\s*\\d?frac\{([^{}]+)\}\{([^{}]+)\}$/);
  if (fracLatex) {
    const sign = s.trim().startsWith("-") ? -1 : 1;
    const num = parseMathNumber(fracLatex[1]);
    const den = parseMathNumber(fracLatex[2]);
    if (num !== null && den !== null && den !== 0) return sign * (num / den);
  }

  // Strip trailing punctuation/currency/units while keeping numeric token
  let cleaned = s
    .replace(/,/g, "")
    .replace(/^[$€£¥￥]\s*/, "")
    .replace(/[。．.,;!?]+$/, "")
    .trim();

  // Percentage
  const pctMatch = cleaned.match(/^([+-]?(?:\d+\.?\d*|\.\d+))\s*%$/);
  if (pctMatch) {
    const v = Number(pctMatch[1]);
    return Number.isFinite(v) ? { value: v / 100, isPercent: true, rawNum: v } : null;
  }

  // Plain fraction a/b
  const fracPlain = cleaned.match(/^([+-]?\d+(?:\.\d+)?)\s*\/\s*([+-]?\d+(?:\.\d+)?)$/);
  if (fracPlain) {
    const a = Number(fracPlain[1]);
    const b = Number(fracPlain[2]);
    if (Number.isFinite(a) && Number.isFinite(b) && b !== 0) return a / b;
  }

  // Standard number (supports scientific notation)
  if (/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(cleaned)) {
    const v = Number(cleaned);
    return Number.isFinite(v) ? (Object.is(v, -0) ? 0 : v) : null;
  }
  return null;
}

export function extractMathCandidate(text) {
  const s = normalizeWhitespace(text);
  if (!s) return null;

  // 1. \boxed{...}
  const boxed = extractLastBoxed(s);
  if (boxed != null) {
    const parsed = parseMathNumber(boxed);
    if (parsed !== null) return parsed;
  }

  // 2. GSM8K #### delimiter
  const gsm = s.match(/####\s*([^\n]+)/);
  if (gsm) {
    const parsed = parseMathNumber(gsm[1]);
    if (parsed !== null) return parsed;
    const nums = gsm[1].match(/[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?/g);
    if (nums?.length) return parseMathNumber(nums.at(-1));
  }

  // 3. Explicit answer marker line
  const explicit = [...s.matchAll(/(?:final\s*answer|answer|答案|结果为|等于)\s*(?:is|为|是|:|：)?\s*([^\n]{1,60})/gi)];
  if (explicit.length) {
    const tail = explicit.at(-1)[1];
    const frac = tail.match(/\\d?frac\{[^{}]+\}\{[^{}]+\}/);
    if (frac) {
      const p = parseMathNumber(frac[0]);
      if (p !== null) return p;
    }
    const nums = tail.match(/[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?%?/g);
    if (nums?.length) return parseMathNumber(nums.at(-1));
  }

  // 4. Last numeric token in response (EvalScope GSM8K fallback)
  const latexFracs = [...s.matchAll(/[+-]?\s*\\d?frac\{[^{}]+\}\{[^{}]+\}/g)];
  const allNums = [
    ...s.matchAll(
      /[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?%?/g,
    ),
  ];
  const lastLatex = latexFracs.at(-1);
  const lastNum = allNums.at(-1);
  if (lastLatex && (!lastNum || lastLatex.index > lastNum.index)) {
    const p = parseMathNumber(lastLatex[0]);
    if (p !== null) return p;
  }
  if (lastNum) return parseMathNumber(lastNum[0]);
  return null;
}

export function scoreMathLastNumber(responseText, expectedAnswer) {
  const pred = extractMathCandidate(responseText);
  const gold = parseMathNumber(expectedAnswer);
  if (pred === null || gold === null) return 0;

  const predVal = typeof pred === "object" ? pred.value : pred;
  const goldVal = typeof gold === "object" ? gold.value : gold;
  const eq = (a, b) =>
    Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));

  if (eq(predVal, goldVal)) return 1;
  // Also accept e.g. "25%" when expected is "25" (and vice versa if one is explicit percent)
  if (typeof pred === "object" && pred.isPercent && eq(pred.rawNum, goldVal))
    return 1;
  if (typeof gold === "object" && gold.isPercent && eq(predVal, gold.rawNum))
    return 1;
  return 0;
}

export function extractMcqLetter(text, choices = "ABCD") {
  const s = normalizeWhitespace(text);
  if (!s) return null;
  const cls = `[${choices.toUpperCase()}]`;

  // 1. \boxed{A}
  const boxed = extractLastBoxed(s);
  if (boxed) {
    const m = stripLatexWrappers(boxed).toUpperCase().match(new RegExp(`\\b(${cls})\\b`));
    if (m) return m[1];
  }

  // 2. Explicit answer patterns (English & Chinese, aligned with EvalScope MMLU/CEval/ARC)
  const patterns = [
    new RegExp(`(?:final\\s*answer|correct\\s*answer|the\\s*answer|answer)\\s*(?:is|:|=|\\s)\\s*(?:option\\s*)?[\\(\\[\\*]*\\s*(${cls})\\s*[\\)\\]\\*]*(?:\\b|[.。,，]|$)`, "gi"),
    new RegExp(`(?:正确选项|正确答案|最终答案|答案|故选|因此选|所以选|应选|选择)\\s*(?:是|为|:|：)?\\s*[\\(（\\[\\*【]*\\s*(${cls})\\s*[\\)）\\]\\*】]*`, "gi"),
  ];
  for (const re of patterns) {
    const matches = [...s.matchAll(re)];
    if (matches.length) return matches.at(-1)[1].toUpperCase();
  }

  // 3. Entire response is just a single option like "B" or "(B)." or "B. xxx"
  const headOnly = s.match(new RegExp(`^[\\(（\\[\\*]*\\s*(${cls})\\s*[\\)）\\]\\*]*\\s*(?:[.、:：\\)]|$)`, "i"));
  if (headOnly && s.length <= 24) return headOnly[1].toUpperCase();

  // 4. Last standalone option letter on the final non-empty line, else anywhere
  const lastLine = s.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) || s;
  const lineMatches = [...lastLine.matchAll(new RegExp(`(?:^|[^A-Za-z0-9])(${cls})(?:$|[^A-Za-z0-9])`, "g"))];
  if (lineMatches.length) return lineMatches.at(-1)[1].toUpperCase();

  const anyMatches = [...s.matchAll(new RegExp(`\\b(${cls})\\b`, "g"))];
  if (anyMatches.length) return anyMatches.at(-1)[1].toUpperCase();

  return null;
}

export function scoreMcqLetter(responseText, expectedAnswer, meta = {}) {
  const choices = meta?.choices || "ABCD";
  const gold = String(expectedAnswer ?? "").trim().toUpperCase();
  if (!gold) return 0;
  const pred = extractMcqLetter(responseText, choices);
  return pred === gold ? 1 : 0;
}

function countWords(text) {
  const cjk = (text.match(/[\u4e00-\u9fff]/g) || []).length;
  const latin = (text.replace(/[\u4e00-\u9fff]/g, " ").match(/[A-Za-z0-9_'-]+/g) || []).length;
  return cjk + latin;
}

export function scoreIfevalConstraints(responseText, expectedAnswer) {
  const s = normalizeWhitespace(responseText);
  if (!s) return 0;

  let spec = expectedAnswer;
  if (typeof spec === "string") {
    try {
      spec = JSON.parse(spec);
    } catch {
      return 0;
    }
  }
  if (!spec || typeof spec !== "object") return 0;

  const checks = [];

  if (spec.no_markdown_fence) {
    checks.push(!/```/.test(s));
  }

  if (spec.json_valid || spec.json_keys || spec.json_equals) {
    let parsed = null;
    try {
      parsed = JSON.parse(s);
    } catch {
      parsed = null;
    }
    checks.push(parsed !== null && typeof parsed === "object");
    if (Array.isArray(spec.json_keys)) {
      checks.push(
        parsed !== null &&
          typeof parsed === "object" &&
          !Array.isArray(parsed) &&
          spec.json_keys.every((k) => Object.prototype.hasOwnProperty.call(parsed, k)),
      );
    }
    if (spec.json_equals && typeof spec.json_equals === "object") {
      checks.push(
        parsed !== null &&
          typeof parsed === "object" &&
          Object.entries(spec.json_equals).every(
            ([k, v]) => JSON.stringify(parsed[k]) === JSON.stringify(v),
          ),
      );
    }
  }

  if (Array.isArray(spec.must_include)) {
    const hay = spec.case_sensitive ? s : s.toLowerCase();
    for (const kw of spec.must_include) {
      const needle = spec.case_sensitive ? String(kw) : String(kw).toLowerCase();
      checks.push(hay.includes(needle));
    }
  }

  if (Array.isArray(spec.forbidden_words)) {
    const hay = s.toLowerCase();
    for (const bad of spec.forbidden_words) {
      checks.push(!hay.includes(String(bad).toLowerCase()));
    }
  }

  const lines = s.split("\n").map((l) => l.trim()).filter(Boolean);
  if (spec.exact_lines != null) checks.push(lines.length === Number(spec.exact_lines));
  if (spec.min_lines != null) checks.push(lines.length >= Number(spec.min_lines));
  if (spec.max_lines != null) checks.push(lines.length <= Number(spec.max_lines));

  const words = countWords(s);
  if (spec.min_words != null) checks.push(words >= Number(spec.min_words));
  if (spec.max_words != null) checks.push(words <= Number(spec.max_words));
  if (spec.min_chars != null) checks.push(s.length >= Number(spec.min_chars));
  if (spec.max_chars != null) checks.push(s.length <= Number(spec.max_chars));

  if (spec.uppercase_only) {
    const letters = s.match(/[A-Za-z]/g) || [];
    checks.push(letters.length > 0 && letters.every((ch) => ch === ch.toUpperCase()));
  }
  if (spec.lowercase_only) {
    const letters = s.match(/[A-Za-z]/g) || [];
    checks.push(letters.length > 0 && letters.every((ch) => ch === ch.toLowerCase()));
  }

  if (spec.starts_with != null) checks.push(s.startsWith(String(spec.starts_with)));
  if (spec.ends_with != null) checks.push(s.endsWith(String(spec.ends_with)));

  if (spec.bullet_count != null) {
    const bullets = lines.filter((l) => /^(?:[-*•]|\d+[.)])\s+/.test(l)).length;
    checks.push(bullets === Number(spec.bullet_count));
  }

  if (spec.regex) {
    try {
      checks.push(new RegExp(spec.regex, spec.regex_flags || "").test(s));
    } catch {
      checks.push(false);
    }
  }

  if (!checks.length) return 0;
  return checks.every(Boolean) ? 1 : 0;
}

export function scoreExactMatch(responseText, expectedAnswer, meta = {}) {
  const s = normalizeWhitespace(responseText);
  if (!s) return 0;
  const caseSensitive = Boolean(meta?.case_sensitive);
  const norm = (x) => {
    const t = normalizeWhitespace(x).replace(/^[`"'“”‘’]+|[`"'“”‘’。．.!！]+$/g, "").trim();
    return caseSensitive ? t : t.toLowerCase();
  };
  const candidates = Array.isArray(expectedAnswer) ? expectedAnswer : [expectedAnswer];
  const pred = norm(s);
  return candidates.some((c) => pred === norm(c)) ? 1 : 0;
}

export function scoreRegexMatch(responseText, expectedAnswer, meta = {}) {
  const s = normalizeWhitespace(responseText);
  if (!s) return 0;
  try {
    const flags = meta?.flags ?? "i";
    const ok = new RegExp(String(expectedAnswer), flags).test(s);
    if (!ok) return 0;
    if (meta?.forbid_regex) {
      if (new RegExp(String(meta.forbid_regex), flags).test(s)) return 0;
    }
    return 1;
  } catch {
    return 0;
  }
}

export const SCORERS = {
  mcq_letter: scoreMcqLetter,
  math_last_number: scoreMathLastNumber,
  ifeval_constraints: scoreIfevalConstraints,
  exact_match: scoreExactMatch,
  regex_match: scoreRegexMatch,
};

export function gradeResponse(responseText, question) {
  const fn = SCORERS[question?.scorer];
  if (!fn) return 0;
  const raw = fn(responseText, question.answer, question.meta || {});
  if (!Number.isFinite(raw)) return 0;
  return Math.max(0, Math.min(1, raw));
}

export function classifyAndScoreAttempt({
  finish_reason,
  error,
  response_text,
  question,
}) {
  const reason = finish_reason == null || finish_reason === ""
    ? null
    : String(finish_reason) === "length"
      ? "max_tokens"
      : String(finish_reason);

  if (error) {
    return { outcome: "failed", finish_reason: reason, score: null };
  }
  if (reason === "max_tokens" || reason === "length") {
    return { outcome: "truncated", finish_reason: "max_tokens", score: null };
  }
  if (reason === "stop" || reason === "end_turn") {
    return {
      outcome: "ok",
      finish_reason: reason,
      score: gradeResponse(response_text || "", question),
    };
  }
  return { outcome: "abnormal", finish_reason: reason, score: null };
}
