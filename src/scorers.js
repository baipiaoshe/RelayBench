// Pure ESM JS EvalScope-compatible scorers (isomorphic: Node.js, Cloudflare Workers, Browser)

function normalizeWhitespace(s) {
  return String(s ?? "").replace(/\r\n/g, "\n").trim();
}

function stripLatexWrappers(raw) {
  let s = String(raw ?? "").trim();
  s = s.replace(/^\$+|\$+$/g, "").trim();
  s = s.replace(/^\\\(|\\\)$/g, "").trim();
  s = s.replace(/^\\\[|\\\]$/g, "").trim();
  s = s.replace(/\\\$/g, "$");
  s = s.replace(/\{,\}/g, ",");
  s = s.replace(/\\%/g, "%");
  s = s.replace(/\\sqrt\s*([0-9])/g, "\\sqrt{$1}");
  s = s.replace(/\\(?:text|mathrm|mathbf|textbf|operatorname|mbox)\{([^}]*)\}/g, " $1 ");
  s = s.replace(/\\left|\\right/g, "");
  s = s.replace(/\\[,;! ]|\\q?quad/g, " ");
  s = s.replace(/\s+/g, " ").trim();
  return s;
}

function canonicalSymbolicMath(raw) {
  let s = stripLatexWrappers(raw);
  s = s.replace(/\\d?frac/g, "\\frac").replace(/\\tfrac/g, "\\frac");
  s = s.replace(/\s+/g, "");
  s = s.replace(/^\$+|\$+$/g, "").replace(/[。．.,;!?]+$/, "");
  return s.toLowerCase();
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

function extractBalancedBraceGroup(s, openIdx) {
  if (s[openIdx] !== "{") return null;
  let depth = 0;
  for (let i = openIdx; i < s.length; i++) {
    if (s[i] === "{") depth++;
    else if (s[i] === "}") {
      depth--;
      if (depth === 0) return { content: s.slice(openIdx + 1, i), endIdx: i };
    }
  }
  return null;
}

function evalSimpleMathExpr(cleaned) {
  // Handle basic constants/radicals common in MATH-500: \sqrt{n}, a\sqrt{b}, a\pi, \frac{a}{b} (supports nested braces)
  let s = cleaned.trim();
  if (!s) return null;

  // \frac{num}{den}, \dfrac{num}{den}, \tfrac{num}{den}
  const fracHead = s.match(/^([+-]?)\s*\\[dt]?frac\s*\{/);
  if (fracHead) {
    const sign = fracHead[1] === "-" ? -1 : 1;
    const g1 = extractBalancedBraceGroup(s, fracHead[0].length - 1);
    if (g1) {
      let nextIdx = g1.endIdx + 1;
      while (nextIdx < s.length && /\s/.test(s[nextIdx])) nextIdx++;
      const g2 = extractBalancedBraceGroup(s, nextIdx);
      if (g2 && g2.endIdx === s.length - 1) {
        const num = parseMathNumber(g1.content);
        const den = parseMathNumber(g2.content);
        const nVal = typeof num === "object" && num ? num.value : num;
        const dVal = typeof den === "object" && den ? den.value : den;
        if (nVal !== null && dVal !== null && dVal !== 0) return sign * (nVal / dVal);
      }
    }
  }

  // a\sqrt{b} or \sqrt{b}
  const sqrtM = s.match(/^([+-]?(?:\d+(?:\.\d+)?)?)?\s*\\sqrt\{([^{}]+)\}$/);
  if (sqrtM) {
    const coefStr = sqrtM[1];
    const coef = !coefStr || coefStr === "+" ? 1 : coefStr === "-" ? -1 : Number(coefStr);
    const inner = parseMathNumber(sqrtM[2]);
    const iVal = typeof inner === "object" && inner ? inner.value : inner;
    if (Number.isFinite(coef) && iVal !== null && iVal >= 0) {
      return coef * Math.sqrt(iVal);
    }
  }

  // a\pi or \pi
  const piM = s.match(/^([+-]?(?:\d+(?:\.\d+)?)?)?\s*\\pi$/);
  if (piM) {
    const coefStr = piM[1];
    const coef = !coefStr || coefStr === "+" ? 1 : coefStr === "-" ? -1 : Number(coefStr);
    if (Number.isFinite(coef)) return coef * Math.PI;
  }

  return null;
}

export function parseMathNumber(raw) {
  if (raw == null) return null;
  let s = stripLatexWrappers(raw);
  if (!s) return null;

  // Strip trailing punctuation/currency while keeping numeric token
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

  // LaTeX fraction / sqrt / pi expressions
  const exprVal = evalSimpleMathExpr(cleaned);
  if (exprVal !== null && Number.isFinite(exprVal)) return exprVal;

  return null;
}

function parseLeadingBoxedNumber(boxedRaw) {
  const direct = parseMathNumber(boxedRaw);
  if (direct !== null) return direct;
  const s = stripLatexWrappers(boxedRaw).replace(/^[$€£¥￥]\s*/, "").trim();
  // Handle boxed answers with trailing units/explanations like "160 minutes, or 2 hours 40 minutes" or "540 meters per week"
  const leadLatex = s.match(/^([+-]?\s*\\[dt]?frac\{[^{}]+\}\{[^{}]+\}|[+-]?(?:\d+(?:\.\d+)?)?\s*\\sqrt\{[^{}]+\}|[+-]?(?:\d+(?:\.\d+)?)?\s*\\pi)/);
  if (leadLatex) {
    const p = parseMathNumber(leadLatex[1]);
    if (p !== null) return p;
  }
  const leadNum = s.match(/^([+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?%?)(?=$|[\s,a-zA-Z\u4e00-\u9fff()（）])/);
  if (leadNum) {
    const p = parseMathNumber(leadNum[1]);
    if (p !== null) return p;
  }
  return null;
}

export function extractMathCandidate(text) {
  const s = normalizeWhitespace(text);
  if (!s) return null;

  // 1. \boxed{...} (supports numeric + unit-suffixed boxed values like \boxed{\$70{,}000} or \boxed{160\text{ minutes...}})
  const boxed = extractLastBoxed(s);
  if (boxed != null) {
    const parsed = parseLeadingBoxedNumber(boxed);
    if (parsed !== null) return parsed;
  }

  // 2. GSM8K #### delimiter
  const gsm = s.match(/####\s*([^\n]+)/);
  if (gsm) {
    const parsed = parseLeadingBoxedNumber(gsm[1]);
    if (parsed !== null) return parsed;
    const nums = gsm[1].replace(/\{,\}/g, ",").match(/[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?%?/g);
    if (nums?.length) return parseMathNumber(nums.at(-1));
  }

  // 3. Explicit answer marker line
  const explicit = [...s.matchAll(/(?:final\s*answer|answer|答案|结果为|等于)\s*(?:is|为|是|:|：)?\s*([^\n]{1,80})/gi)];
  if (explicit.length) {
    const tail = explicit.at(-1)[1].replace(/\{,\}/g, ",").replace(/\\\$/g, "$");
    const frac = tail.match(/[+-]?\s*\\[dt]?frac\{[^{}]+\}\{[^{}]+\}/);
    if (frac) {
      const p = parseMathNumber(frac[0]);
      if (p !== null) return p;
    }
    const nums = tail.match(/[+-]?(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?(?:\s*\/\s*\d+(?:\.\d+)?)?%?/g);
    if (nums?.length) return parseMathNumber(nums.at(-1));
  }

  // 4. Last numeric token in response (fallback when no \boxed or explicit answer marker)
  const norm = s.replace(/\{,\}/g, ",").replace(/\\\$/g, "$");
  const latexFracs = [...norm.matchAll(/[+-]?\s*\\[dt]?frac\{[^{}]+\}\{[^{}]+\}/g)];
  const allNums = [
    ...norm.matchAll(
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
  const s = normalizeWhitespace(responseText);
  if (!s) return 0;

  const pred = extractMathCandidate(s);
  const gold = parseMathNumber(expectedAnswer);
  if (pred !== null && gold !== null) {
    const predVal = typeof pred === "object" ? pred.value : pred;
    const goldVal = typeof gold === "object" ? gold.value : gold;
    const eq = (a, b) =>
      Math.abs(a - b) <= 1e-5 * Math.max(1, Math.abs(a), Math.abs(b));

    if (eq(predVal, goldVal)) return 1;
    if (typeof pred === "object" && pred.isPercent && eq(pred.rawNum, goldVal))
      return 1;
    if (typeof gold === "object" && gold.isPercent && eq(predVal, gold.rawNum))
      return 1;
    return 0;
  }

  // Symbolic LaTeX fallback (e.g. MATH-500 tuples "(3,-2)" or symbolic expressions inside \boxed{})
  const boxed = extractLastBoxed(s);
  if (boxed != null && expectedAnswer != null) {
    const cb = canonicalSymbolicMath(boxed);
    const cg = canonicalSymbolicMath(expectedAnswer);
    if (cb && cg && cb === cg) return 1;
  }
  return 0;
}

export function extractMcqLetter(text, choices = "ABCD") {
  const s = normalizeWhitespace(text);
  if (!s) return null;
  const allowed = String(choices || "ABCD").toUpperCase().replace(/[^A-Z]/g, "") || "ABCD";
  const cls = `[${allowed}]`;

  // 1. \boxed{A} (EvalScope math/MCQ convention)
  const boxed = extractLastBoxed(s);
  if (boxed) {
    const cleanBox = stripLatexWrappers(boxed).toUpperCase();
    const m = cleanBox.match(new RegExp(`^[\\(\\[\\*]*\\s*(${cls})\\s*[\\)\\]\\*.]*$`));
    if (m) return m[1];
  }

  // 2. Explicit answer patterns (aligned strictly with EvalScope parse_answers / parse_answers_zh)
  const patterns = [
    new RegExp(`(?:final\\s*answer|correct\\s*answer|the\\s*answer|answer)\\s*(?:is|:|=)\\s*(?:option\\s*)?[\\(\\[\\*]*\\s*(${cls})\\s*[\\)\\]\\*]*(?:\\b|[.。,，]|$)`, "gi"),
    new RegExp(`(?:正确选项|正确答案|最终答案|答案|故选|因此选|所以选|应选|选择)\\s*(?:是|为|:|：)?\\s*[\\(（\\[\\*【]*\\s*(${cls})\\s*[\\)）\\]\\*】]*(?:[^A-Za-z]|$)`, "gi"),
  ];
  for (const re of patterns) {
    const matches = [...s.matchAll(re)];
    if (matches.length) return matches.at(-1)[1].toUpperCase();
  }

  // 3. Bare single option on entire response (EvalScope _fallback_parse_answer: "B", "(B)", "B.")
  const bare = s.match(new RegExp(`^[\\(（\\[\\*【]*\\s*(${cls})\\s*[\\)）\\]\\*】]*\\s*[.。、:：]?$`, "i"));
  if (bare) return bare[1].toUpperCase();

  // 4. Final non-empty line ONLY if the entire final line is literally an option marker (never scan prose for "A"!)
  const lastLine = s.split("\n").map((l) => l.trim()).filter(Boolean).at(-1) || "";
  const lastLineExact = lastLine.match(
    new RegExp(`^[\\(（\\[\\*【]*\\s*(${cls})\\s*[\\)）\\]\\*】]*\\s*[.。、:：]?$`, "i"),
  );
  if (lastLineExact) return lastLineExact[1].toUpperCase();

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

function checkRelation(actual, relation, target) {
  const rel = String(relation || "").toLowerCase();
  const n = Number(target);
  if (!Number.isFinite(n)) return false;
  if (rel.includes("at least") || rel === ">=" || rel === "min") return actual >= n;
  if (rel.includes("less than") || rel === "<") return actual < n;
  if (rel.includes("at most") || rel === "<=" || rel === "max") return actual <= n;
  return actual === n;
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

  if (spec.no_comma) {
    checks.push(!/,/.test(s));
  }

  if (spec.wrap_double_quotes) {
    checks.push(s.length >= 2 && s.startsWith('"') && s.endsWith('"'));
  }

  if (spec.title_wrapped) {
    checks.push(/<<[^<>\n]+>>/.test(s));
  }

  if (spec.min_highlighted_sections != null) {
    const bold = s.match(/\*\*[^*\n]+\*\*/g) || [];
    const stripped = s.replace(/\*\*[^*\n]+\*\*/g, "");
    const italic = stripped.match(/\*[^*\n]+\*/g) || [];
    checks.push(bold.length + italic.length >= Number(spec.min_highlighted_sections));
  }

  if (spec.min_placeholders != null) {
    const ph = s.match(/\[[^\[\]\n]{1,80}\]/g) || [];
    checks.push(ph.length >= Number(spec.min_placeholders));
  }

  if (spec.postscript_marker) {
    const mk = escapeRegExp(String(spec.postscript_marker).trim());
    checks.push(new RegExp(`(?:^|\\s)${mk}`, "i").test(s));
  }

  if (spec.multiple_sections && typeof spec.multiple_sections === "object") {
    const splitter = escapeRegExp(String(spec.multiple_sections.splitter || "SECTION").trim());
    const matches = s.match(new RegExp(`\\b${splitter}\\s*\\d+`, "gi")) || [];
    checks.push(matches.length >= Number(spec.multiple_sections.num_sections || 1));
  }

  if (spec.exact_paragraphs != null || spec.min_paragraphs != null) {
    const paras = (
      spec.paragraph_divider === "***"
        ? s.split(/\n\s*\*\*\*\s*\n/)
        : s.split(/\n\s*\n/)
    )
      .map((p) => p.trim())
      .filter(Boolean);
    if (spec.exact_paragraphs != null) checks.push(paras.length === Number(spec.exact_paragraphs));
    if (spec.min_paragraphs != null) checks.push(paras.length >= Number(spec.min_paragraphs));
  }

  if (spec.min_sentences != null || spec.max_sentences != null) {
    const sents = s
      .split(/[.!?。！？]+(?:\s|$)/)
      .map((x) => x.trim())
      .filter((x) => /[A-Za-z0-9\u4e00-\u9fff]/.test(x));
    if (spec.min_sentences != null) checks.push(sents.length >= Number(spec.min_sentences));
    if (spec.max_sentences != null) checks.push(sents.length <= Number(spec.max_sentences));
  }

  if (Array.isArray(spec.keyword_freq)) {
    for (const rule of spec.keyword_freq) {
      const kw = String(rule?.keyword || "").trim();
      if (!kw) continue;
      const re = new RegExp(`\\b${escapeRegExp(kw)}\\b`, "gi");
      const cnt = (s.match(re) || []).length;
      checks.push(checkRelation(cnt, rule.relation, rule.frequency));
    }
  }

  if (Array.isArray(spec.letter_freq)) {
    for (const rule of spec.letter_freq) {
      const lt = String(rule?.letter || "").trim().toLowerCase();
      if (!lt) continue;
      const cnt = (s.toLowerCase().match(new RegExp(escapeRegExp(lt), "g")) || []).length;
      checks.push(checkRelation(cnt, rule.relation, rule.frequency));
    }
  }

  if (spec.capital_word_freq && typeof spec.capital_word_freq === "object") {
    const latinWords = s.match(/\b[A-Za-z]+\b/g) || [];
    const capsCount = latinWords.filter((w) => w === w.toUpperCase() && /[A-Z]/.test(w)).length;
    checks.push(
      checkRelation(
        capsCount,
        spec.capital_word_freq.relation,
        spec.capital_word_freq.frequency,
      ),
    );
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
