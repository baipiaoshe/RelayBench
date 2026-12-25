import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyAndScoreAttempt,
  extractMathCandidate,
  extractMcqLetter,
  gradeResponse,
  scoreIfevalConstraints,
  scoreMathLastNumber,
  scoreMcqLetter,
} from "./scorers.js";

test("MCQ 选择题评分器支持中英文解释包裹与 boxed 格式", () => {
  assert.equal(extractMcqLetter("分析完毕，因此正确选项为（C）。"), "C");
  assert.equal(extractMcqLetter("After reasoning, the final answer is **B**."), "B");
  assert.equal(extractMcqLetter("So \\boxed{D}"), "D");
  assert.equal(extractMcqLetter("A."), "A");
  assert.equal(scoreMcqLetter("经过推导，答案：B", "B"), 1);
  assert.equal(scoreMcqLetter("经过推导，答案：A", "B"), 0);
});

test("数学评分器支持 boxed、####、千分位、分数与百分比归一化", () => {
  assert.equal(scoreMathLastNumber("计算过程如下：\\boxed{3,560}", "3560"), 1);
  assert.equal(scoreMathLastNumber("Step 1...\n#### 84.0", "84"), 1);
  assert.equal(scoreMathLastNumber("结果等于 \\boxed{\\frac{3}{4}}", "0.75"), 1);
  assert.equal(scoreMathLastNumber("最终答案为 3/4", "0.75"), 1);
  assert.equal(scoreMathLastNumber("占比是 50%", "0.5"), 1);
  assert.equal(scoreMathLastNumber("总共 $1,250.50 元", "1250.5"), 1);
  assert.equal(scoreMathLastNumber("答案是 99", "100"), 0);
  assert.equal(extractMathCandidate("no numbers here"), null);
});

test("IFEval 指令遵循评分器校验 JSON、行数、禁词、大小写与字数", () => {
  const jsonSpec = JSON.stringify({
    json_valid: true,
    no_markdown_fence: true,
    json_equals: { ok: true, sum: 19 },
  });
  assert.equal(scoreIfevalConstraints('{"ok":true,"sum":19}', jsonSpec), 1);
  assert.equal(scoreIfevalConstraints('```json\n{"ok":true,"sum":19}\n```', jsonSpec), 0);

  const listSpec = {
    exact_lines: 3,
    bullet_count: 3,
    forbidden_words: ["fast", "cheap"],
  };
  assert.equal(
    scoreIfevalConstraints("- tracks p95\n- detects outages\n- improves reliability", listSpec),
    1,
  );
  assert.equal(
    scoreIfevalConstraints("- fast response\n- detects outages\n- improves reliability", listSpec),
    0,
  );

  const upperSpec = {
    exact_lines: 1,
    uppercase_only: true,
    must_include: ["RELAY"],
    ends_with: "VERIFIED",
    case_sensitive: true,
  };
  assert.equal(scoreIfevalConstraints("THIS RELAY STATUS IS VERIFIED", upperSpec), 1);
  assert.equal(scoreIfevalConstraints("This RELAY status is VERIFIED", upperSpec), 0);
});

test("四类状态映射与 RelayBench 榜单规则完全一致", () => {
  const q = { scorer: "math_last_number", answer: "42", meta: {} };
  assert.deepEqual(
    classifyAndScoreAttempt({ finish_reason: "stop", error: null, response_text: "\\boxed{42}", question: q }),
    { outcome: "ok", finish_reason: "stop", score: 1 },
  );
  assert.deepEqual(
    classifyAndScoreAttempt({ finish_reason: "end_turn", error: null, response_text: "41", question: q }),
    { outcome: "ok", finish_reason: "end_turn", score: 0 },
  );
  assert.deepEqual(
    classifyAndScoreAttempt({ finish_reason: "length", error: null, response_text: "42", question: q }),
    { outcome: "truncated", finish_reason: "max_tokens", score: null },
  );
  assert.deepEqual(
    classifyAndScoreAttempt({ finish_reason: "content_filter", error: null, response_text: "42", question: q }),
    { outcome: "abnormal", finish_reason: "content_filter", score: null },
  );
  assert.deepEqual(
    classifyAndScoreAttempt({ finish_reason: "stop", error: "timeout", response_text: "42", question: q }),
    { outcome: "failed", finish_reason: "stop", score: null },
  );
  assert.equal(
    gradeResponse("NO", { scorer: "regex_match", answer: "\\bno\\b", meta: { forbid_regex: "\\byes\\b" } }),
    1,
  );
  assert.equal(
    gradeResponse("YES and NO", { scorer: "regex_match", answer: "\\bno\\b", meta: { forbid_regex: "\\byes\\b" } }),
    0,
  );
});
