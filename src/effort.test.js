import test from "node:test";
import assert from "node:assert/strict";
import {
  EFFORT_TIERS,
  formatModelWithEffort,
  normalizeEfforts,
  parseModelEffort,
  resolveEffortMapping,
} from "./effort.js";

test("分级标识规范化、格式化与解析", () => {
  assert.deepEqual(normalizeEfforts(["max", "low", "invalid", "low", "xhigh"]), [
    "low",
    "xhigh",
    "max",
  ]);
  assert.equal(formatModelWithEffort("gpt-6.3-astra", "high"), "gpt-6.3-astra~high");
  assert.equal(formatModelWithEffort("gpt-6.3-astra~low", "max"), "gpt-6.3-astra~max");
  assert.equal(formatModelWithEffort("gpt-6.3-astra", "default"), "gpt-6.3-astra");
  assert.deepEqual(parseModelEffort("claude-opus-5-6~xhigh"), {
    base: "claude-opus-5-6",
    effort: "xhigh",
  });
  assert.deepEqual(parseModelEffort("Model Alpha"), { base: "Model Alpha", effort: null });
});

test("自动映射：优先中转站后缀模型，其次按协议与模型家族映射，不支持档位显式标出", () => {
  // 1) Relay suffix model takes priority over parameter injection
  const relaySuffix = resolveEffortMapping({
    baseModel: "gemini-4-hydrogen",
    protocol: "chat",
    effort: "xhigh",
    availableModels: ["gemini-4-hydrogen", "gemini-4-hydrogen-xhigh"],
  });
  assert.equal(relaySuffix.supported, true);
  assert.equal(relaySuffix.mode, "model_suffix");
  assert.equal(relaySuffix.requestModel, "gemini-4-hydrogen-xhigh");
  assert.deepEqual(relaySuffix.bodyPatch, {});

  // 1b) Sibling suffix resolution when relay only lists suffixed IDs (e.g. claude-opus-5-5-low)
  const siblingSuffix = resolveEffortMapping({
    baseModel: "claude-opus-5-5-low",
    protocol: "chat",
    effort: "high",
    availableModels: ["claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high"],
  });
  assert.equal(siblingSuffix.supported, true);
  assert.equal(siblingSuffix.mode, "model_suffix");
  assert.equal(siblingSuffix.requestModel, "claude-opus-5-5-high");

  // 2) Gemini modern has no native max tier -> explicitly marked unsupported
  const gemMax = resolveEffortMapping({
    baseModel: "gemini-4-hydrogen",
    protocol: "chat",
    effort: "max",
  });
  assert.equal(gemMax.supported, false);

  // 3) Anthropic Claude 5 adaptive vs Claude 4.5 legacy budget_tokens
  const c5 = resolveEffortMapping({
    baseModel: "claude-sonnet-5-6",
    protocol: "anthropic",
    effort: "xhigh",
  });
  assert.equal(c5.supported, true);
  assert.deepEqual(c5.bodyPatch, {
    thinking: { type: "adaptive" },
    output_config: { effort: "xhigh" },
  });
  const c45 = resolveEffortMapping({
    baseModel: "claude-sonnet-4-5",
    protocol: "anthropic",
    effort: "high",
  });
  assert.equal(c45.supported, true);
  assert.equal(c45.bodyPatch.thinking.budget_tokens, 12000);
  assert.ok(c45.minMaxTokens > c45.bodyPatch.thinking.budget_tokens);

  // 4) Qwen maps to enable_thinking + thinking_budget
  const qw = resolveEffortMapping({
    baseModel: "qwen4-max",
    protocol: "chat",
    effort: "high",
  });
  assert.equal(qw.supported, true);
  assert.deepEqual(qw.bodyPatch, { enable_thinking: true, thinking_budget: 8192 });

  // 5) OpenAI Responses uses reasoning.effort; default un-tiered sends empty patch
  const oaiResp = resolveEffortMapping({
    baseModel: "gpt-6.3-astra",
    protocol: "responses",
    effort: "max",
  });
  assert.deepEqual(oaiResp.bodyPatch, { reasoning: { effort: "max" } });

  const defMap = resolveEffortMapping({
    baseModel: "wb-ai/hy4.1-flash",
    protocol: "chat",
    effort: "default",
  });
  assert.equal(defMap.supported, true);
  assert.equal(defMap.mode, "default");
  assert.deepEqual(defMap.bodyPatch, {});
  assert.equal(EFFORT_TIERS.length, 5);
});
