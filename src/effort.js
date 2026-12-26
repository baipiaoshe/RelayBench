// Pure ESM cross-provider reasoning/thinking effort mapper (Node.js + Browser + Workers isomorphic).
// Unified tiers aligned with 2025-2026 provider specs: low | medium | high | xhigh | max
// Omitting or leaving all tiers unchecked maps to "default" (no tier override / fallback).

export const EFFORT_TIERS = ["low", "medium", "high", "xhigh", "max"];

export const EFFORT_MIN_MAX_TOKENS = {
  default: 2048,
  low: 2048,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
  max: 24576,
};

const BUDGET_TOKENS_MAP = {
  low: 1024,
  medium: 4096,
  high: 12000,
  xhigh: 20000,
  max: 32000,
};

const QWEN_BUDGET_MAP = {
  low: 1024,
  medium: 4096,
  high: 8192,
  xhigh: 16384,
  max: 32768,
};

export function normalizeEfforts(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const v = String(item || "").trim().toLowerCase();
    if (EFFORT_TIERS.includes(v) && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  }
  // Keep canonical low -> max order
  return EFFORT_TIERS.filter((t) => out.includes(t));
}

export function parseModelEffort(modelName) {
  const s = String(modelName || "").trim();
  const m = s.match(/^(.*)~(low|medium|high|xhigh|max)$/i);
  if (!m) return { base: s, effort: null };
  return { base: m[1], effort: m[2].toLowerCase() };
}

export function formatModelWithEffort(baseModel, effort) {
  const { base } = parseModelEffort(baseModel);
  const cleanEffort = String(effort || "").trim().toLowerCase();
  if (!cleanEffort || cleanEffort === "default" || !EFFORT_TIERS.includes(cleanEffort)) {
    return base;
  }
  return `${base}~${cleanEffort}`;
}

export function detectModelFamily(modelName) {
  const m = parseModelEffort(modelName).base.toLowerCase();
  if (/claude|anthropic/.test(m)) {
    // Legacy Claude 3.x / 4.0 / 4.5 use budget_tokens; Claude 4.6+ / 5.x use adaptive effort
    const legacy = /claude-?(?:3|4[.-]0|4[.-]5)|(?:sonnet|opus|haiku)-?4[.-][05]/.test(m);
    return legacy ? "claude_legacy" : "claude_adaptive";
  }
  if (/gemini/.test(m)) {
    const legacy = /gemini-?2[.-]5/.test(m);
    return legacy ? "gemini_legacy" : "gemini_modern";
  }
  if (/qwen/.test(m)) return "qwen";
  if (/deepseek/.test(m)) return "deepseek";
  if (/(^|[/-])o[134]($|[.-])/.test(m)) return "openai_legacy_o";
  if (/gpt-?[56]|codex/.test(m)) return "openai_modern";
  return "generic_openai";
}

function findSuffixMatch(baseModel, effort, availableModels) {
  if (!Array.isArray(availableModels) || !availableModels.length) return null;
  const cleanBase = parseModelEffort(baseModel).base;
  const target = `${cleanBase}-${effort}`.toLowerCase();
  for (const id of availableModels) {
    if (String(id).toLowerCase() === target) return String(id);
  }
  // If user picked an already-suffixed model (e.g. claude-opus-5-5-low where bare claude-opus-5-5
  // is not listed), strip the trailing -<tier> and check if sibling <root>-<effort> exists.
  const stripped = cleanBase.replace(/-(low|medium|high|xhigh|max)$/i, "");
  if (stripped && stripped !== cleanBase) {
    const siblingTarget = `${stripped}-${effort}`.toLowerCase();
    for (const id of availableModels) {
      if (String(id).toLowerCase() === siblingTarget) return String(id);
    }
  }
  return null;
}

/**
 * Resolve how a unified effort tier maps onto the target provider/protocol/relay.
 * Priority:
 * 1. "default" / empty -> no effort parameter (fallback un-tiered request)
 * 2. Relay-exposed suffix model (e.g. `${baseModel}-${effort}` from /v1/models)
 * 3. Protocol + model-family native parameter mapping
 */
export function resolveEffortMapping({
  baseModel,
  protocol = "chat",
  effort = "default",
  availableModels = [],
}) {
  const cleanBase = parseModelEffort(baseModel).base;
  const tier = String(effort || "default").trim().toLowerCase();
  if (!tier || tier === "default") {
    return {
      effort: "default",
      supported: true,
      mode: "default",
      family: detectModelFamily(cleanBase),
      requestModel: cleanBase,
      bodyPatch: {},
      minMaxTokens: EFFORT_MIN_MAX_TOKENS.default,
      note: "默认无分级（不传思考档位参数）",
    };
  }
  if (!EFFORT_TIERS.includes(tier)) {
    return {
      effort: tier,
      supported: false,
      mode: "unsupported",
      family: detectModelFamily(cleanBase),
      requestModel: cleanBase,
      bodyPatch: {},
      minMaxTokens: EFFORT_MIN_MAX_TOKENS.default,
      note: `不支持的档位：${tier}`,
    };
  }

  const family = detectModelFamily(cleanBase);
  const minMaxTokens = EFFORT_MIN_MAX_TOKENS[tier] || 4096;

  // Priority 1: Relay explicitly exposes model-name tier suffix (e.g., gemini-4-hydrogen-xhigh)
  const suffixModel = findSuffixMatch(cleanBase, tier, availableModels);
  if (suffixModel) {
    return {
      effort: tier,
      supported: true,
      mode: "model_suffix",
      family,
      requestModel: suffixModel,
      bodyPatch: {},
      minMaxTokens,
      note: `后缀模型映射 → ${suffixModel}`,
    };
  }

  // Priority 2: Protocol + model family native parameter mapping
  if (protocol === "anthropic") {
    if (family === "claude_legacy") {
      const budget = BUDGET_TOKENS_MAP[tier];
      return {
        effort: tier,
        supported: true,
        mode: "budget",
        family,
        requestModel: cleanBase,
        bodyPatch: { thinking: { type: "enabled", budget_tokens: budget } },
        minMaxTokens: Math.max(minMaxTokens, budget + 2048),
        note: `Claude budget_tokens=${budget}`,
      };
    }
    return {
      effort: tier,
      supported: true,
      mode: "param",
      family,
      requestModel: cleanBase,
      bodyPatch: {
        thinking: { type: "adaptive" },
        output_config: { effort: tier },
      },
      minMaxTokens,
      note: `Claude adaptive effort=${tier}`,
    };
  }

  if (protocol === "responses") {
    if (family === "openai_legacy_o" && (tier === "xhigh" || tier === "max")) {
      return {
        effort: tier,
        supported: false,
        mode: "unsupported",
        family,
        requestModel: cleanBase,
        bodyPatch: {},
        minMaxTokens,
        note: "早期 o 系列仅支持 low/medium/high，无此档位",
      };
    }
    return {
      effort: tier,
      supported: true,
      mode: "param",
      family,
      requestModel: cleanBase,
      bodyPatch: { reasoning: { effort: tier } },
      minMaxTokens,
      note: `Responses reasoning.effort=${tier}`,
    };
  }

  // OpenAI Chat Completions compatible protocol
  if (family === "gemini_modern") {
    if (tier === "max") {
      return {
        effort: tier,
        supported: false,
        mode: "unsupported",
        family,
        requestModel: cleanBase,
        bodyPatch: {},
        minMaxTokens,
        note: "Gemini 最高档为 xhigh，无原生 max 档位",
      };
    }
    return {
      effort: tier,
      supported: true,
      mode: "param",
      family,
      requestModel: cleanBase,
      bodyPatch: { reasoning_effort: tier },
      minMaxTokens,
      note: `Gemini reasoning_effort=${tier}`,
    };
  }

  if (family === "gemini_legacy") {
    if (tier === "xhigh" || tier === "max") {
      return {
        effort: tier,
        supported: false,
        mode: "unsupported",
        family,
        requestModel: cleanBase,
        bodyPatch: {},
        minMaxTokens,
        note: "Gemini 2.5 OpenAI 兼容层仅支持 low/medium/high",
      };
    }
    return {
      effort: tier,
      supported: true,
      mode: "param",
      family,
      requestModel: cleanBase,
      bodyPatch: { reasoning_effort: tier },
      minMaxTokens,
      note: `Gemini 2.5 reasoning_effort=${tier}`,
    };
  }

  if (family === "qwen") {
    const budget = QWEN_BUDGET_MAP[tier];
    return {
      effort: tier,
      supported: true,
      mode: "budget",
      family,
      requestModel: cleanBase,
      bodyPatch: { enable_thinking: true, thinking_budget: budget },
      minMaxTokens: Math.max(minMaxTokens, budget + 2048),
      note: `Qwen thinking_budget=${budget}`,
    };
  }

  if (family === "deepseek") {
    if (tier === "xhigh") {
      return {
        effort: tier,
        supported: false,
        mode: "unsupported",
        family,
        requestModel: cleanBase,
        bodyPatch: {},
        minMaxTokens,
        note: "DeepSeek 无独立 xhigh 档（支持 low/medium/high/max）",
      };
    }
    return {
      effort: tier,
      supported: true,
      mode: "param",
      family,
      requestModel: cleanBase,
      bodyPatch: { thinking: { type: "enabled" }, reasoning_effort: tier },
      minMaxTokens,
      note: `DeepSeek thinking + reasoning_effort=${tier}`,
    };
  }

  if (family === "openai_legacy_o" && (tier === "xhigh" || tier === "max")) {
    return {
      effort: tier,
      supported: false,
      mode: "unsupported",
      family,
      requestModel: cleanBase,
      bodyPatch: {},
      minMaxTokens,
      note: "早期 o 系列仅支持 low/medium/high",
    };
  }

  // OpenAI modern / Claude over Chat proxy / generic OpenAI-compatible
  return {
    effort: tier,
    supported: true,
    mode: "param",
    family,
    requestModel: cleanBase,
    bodyPatch: { reasoning_effort: tier },
    minMaxTokens,
    note: `Chat reasoning_effort=${tier}`,
  };
}
