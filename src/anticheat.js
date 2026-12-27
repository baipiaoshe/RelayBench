// Pure ESM Anti-Cheat Engine (Node.js + Cloudflare Workers isomorphic, zero external deps):
// 1. Domain-separated SHA-256 Merkle Tree (commitments & single-item proofs)
// 2. Dynamic Abandonment Deadline calculation
// 3. MCQ Option Random Permutation (defeats static lookup)
// 4. Parametric Dynamic Question Generators (infinite zero-leak questions)
// 5. Multi-Turn Split Probes (defeats single-turn routing fingerprints & detects context truncation)

const enc = new TextEncoder();

export const QUIZ_MIN_COUNT = 10;
export const QUIZ_MAX_COUNT = 50;
export const ABANDON_WARN_24H = 2;
export const ABANDON_LOCK_24H = 3;

/**
 * Dynamic submission deadline based on question count (10–50) and tier count (1–5):
 * Base 180s + 45s per (question * tier), clamped to [600s, 2400s (single-tier) or 3600s (multi-tier)].
 * - 10 questions x 1 tier -> 630s (10.5 min)
 * - 20 questions x 1 tier -> 1080s (18 min)
 * - 50 questions x 1 tier -> 2400s (40 min)
 * - 10 questions x 3 tiers -> 1530s (25.5 min)
 */
export function computeSessionDeadlineSec(questionCount, tierCount = 1) {
  const n = Math.max(QUIZ_MIN_COUNT, Number(questionCount) || QUIZ_MIN_COUNT);
  const tiers = Math.max(1, Math.min(5, Number(tierCount) || 1));
  const maxCap = tiers > 1 ? 3600 : 2400;
  return Math.min(maxCap, Math.max(600, n * tiers * 45 + 180));
}

export async function sha256Hex(str) {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(String(str ?? "")));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export async function buildMerkleTree(rawLeaves) {
  if (!Array.isArray(rawLeaves) || rawLeaves.length === 0) {
    const empty = await sha256Hex("empty");
    return { root: empty, leaves: [], layers: [[empty]] };
  }
  const leaves = await Promise.all(rawLeaves.map((x) => sha256Hex(`leaf:${x}`)));
  const layers = [leaves];
  let cur = leaves;
  while (cur.length > 1) {
    const next = [];
    for (let i = 0; i < cur.length; i += 2) {
      const left = cur[i];
      const right = i + 1 < cur.length ? cur[i + 1] : cur[i];
      next.push(await sha256Hex(`node:${left}:${right}`));
    }
    layers.push(next);
    cur = next;
  }
  return { root: cur[0], leaves, layers };
}

export function getMerkleProof(tree, index) {
  if (!tree?.layers?.length || index < 0 || index >= tree.leaves.length) return [];
  const proof = [];
  let idx = index;
  for (let lvl = 0; lvl < tree.layers.length - 1; lvl++) {
    const layer = tree.layers[lvl];
    const isRight = idx % 2 === 1;
    const siblingIdx = isRight ? idx - 1 : idx + 1 < layer.length ? idx + 1 : idx;
    proof.push({
      position: isRight ? "left" : "right",
      hash: layer[siblingIdx],
    });
    idx = Math.floor(idx / 2);
  }
  return proof;
}

export async function verifyMerkleProof(rawLeafData, proof, expectedRoot) {
  let acc = await sha256Hex(`leaf:${rawLeafData}`);
  for (const step of proof || []) {
    acc =
      step.position === "left"
        ? await sha256Hex(`node:${step.hash}:${acc}`)
        : await sha256Hex(`node:${acc}:${step.hash}`);
  }
  return acc === expectedRoot;
}

// CSPRNG helper (optionally injectable for deterministic unit tests)
export function defaultRandInt(maxExclusive) {
  if (maxExclusive <= 1) return 0;
  return crypto.getRandomValues(new Uint32Array(1))[0] % maxExclusive;
}

function pick(arr, randInt) {
  return arr[randInt(arr.length)];
}

function shuffleIndices(n, randInt) {
  const arr = Array.from({ length: n }, (_, i) => i);
  for (let i = n - 1; i > 0; i--) {
    const j = randInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// --- 1. MCQ Option Random Permutation (supports 4-option A-D through 10-option A-J for MMLU-Pro) ---
const POSITIONAL_REF_RE =
  /以上(?:都是|皆是|都对|全对|均正确|均错误|皆非|都不对|都不是|两者|三者)|(?:all|none|both|neither)\s+of\s+the\s+(?:above|these|options|statements)|(?:both|neither)\s+\(?[A-J]\)?\s+(?:and|or)\s+\(?[A-J]\)?/i;

export function permuteMcqQuestion(prompt, answer, randInt = defaultRandInt) {
  const letter = String(answer || "").trim().toUpperCase();
  if (!/^[A-J]$/.test(letter)) {
    return { permuted: false, prompt, answer: letter };
  }
  const text = String(prompt || "");
  if (POSITIONAL_REF_RE.test(text)) {
    return { permuted: false, prompt: text, answer: letter };
  }

  // Match contiguous A..J option lines (supports "A. ", "A) ", "(A) ", "A、")
  const lines = text.split(/\r?\n/);
  const optIndexes = [];
  const optBodies = [];
  const optRe = /^\s*(?:\(([A-J])\)|([A-J])[.)、:：])\s+(.+)$/;
  let prefixStyle = null;

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(optRe);
    if (!m) {
      if (optIndexes.length >= 4) break;
      continue;
    }
    const ch = (m[1] || m[2]).toUpperCase();
    const expected = String.fromCharCode(65 + optIndexes.length);
    if (ch === expected) {
      optIndexes.push(i);
      optBodies.push(m[3].trim());
      if (!prefixStyle) {
        prefixStyle = m[1] ? "paren" : lines[i].includes("、") ? "cn" : "dot";
      }
    } else if (ch === "A" && optIndexes.length < 4) {
      optIndexes.length = 0;
      optBodies.length = 0;
      optIndexes.push(i);
      optBodies.push(m[3].trim());
      prefixStyle = m[1] ? "paren" : lines[i].includes("、") ? "cn" : "dot";
    }
    if (optIndexes.length === 10) break;
  }

  const nOpts = optIndexes.length;
  const origAnsIdx = letter.charCodeAt(0) - 65;
  if (nOpts < 4 || origAnsIdx >= nOpts) {
    return { permuted: false, prompt: text, answer: letter };
  }
  for (let k = 1; k < nOpts; k++) {
    if (optIndexes[k] !== optIndexes[k - 1] + 1) {
      return { permuted: false, prompt: text, answer: letter };
    }
  }

  let perm = shuffleIndices(nOpts, randInt);
  if (perm.every((v, idx) => v === idx)) {
    perm = [...perm.slice(1), perm[0]];
  }

  const newAnsIdx = perm.indexOf(origAnsIdx);
  const newAnswer = String.fromCharCode(65 + newAnsIdx);

  const fmt = (idx, body) => {
    const ch = String.fromCharCode(65 + idx);
    if (prefixStyle === "paren") return `(${ch}) ${body}`;
    if (prefixStyle === "cn") return `${ch}、${body}`;
    return `${ch}. ${body}`;
  };

  const outLines = lines.slice();
  for (let k = 0; k < nOpts; k++) {
    outLines[optIndexes[k]] = fmt(k, optBodies[perm[k]]);
  }
  return {
    permuted: true,
    prompt: outLines.join("\n"),
    answer: newAnswer,
    permutation: perm.map((idx) => String.fromCharCode(65 + idx)),
  };
}

// --- 2. Parametric Dynamic Question Generators (Impossible to Lookup) ---
export function generateDynamicProbe(preferredDataset = "gsm8k", randInt = defaultRandInt) {
  const ds = ["gsm8k", "arc", "ifeval"].includes(preferredDataset)
    ? preferredDataset
    : pick(["gsm8k", "arc", "ifeval"], randInt);

  if (ds === "ifeval") {
    const topics = [
      { topic: "云原生微服务可观测性", must: "链路追踪", forbid: "传统" },
      { topic: "电动汽车固态电池散热", must: "热管理", forbid: "燃油" },
      { topic: "低轨卫星激光通信", must: "星间链路", forbid: "光纤" },
      { topic: "数据库多副本一致性", must: "共识协议", forbid: "单机" },
    ];
    const picked = pick(topics, randInt);
    const key1 = pick(["summary", "topic", "overview"], randInt);
    const key2 = pick(["key_factor", "highlight", "core_point"], randInt);
    const key3 = pick(["risk", "challenge", "caveat"], randInt);
    const prompt = [
      `请围绕「${picked.topic}」输出一个合法的 JSON 对象，并严格满足以下全部约束：`,
      `1. 仅输出 JSON 对象本身，不要包含任何 Markdown 代码块标记或额外说明文字；`,
      `2. JSON 必须包含键名 "${key1}"、"${key2}" 和 "${key3}"；`,
      `3. 全部文本内容中必须出现关键词「${picked.must}」；`,
      `4. 全部文本内容中严禁出现词语「${picked.forbid}」。`,
    ].join("\n");
    const constraints = {
      json: true,
      json_keys: [key1, key2, key3],
      include: [picked.must],
      forbid: [picked.forbid],
    };
    return {
      dataset: "ifeval",
      probe_kind: "dynamic",
      scorer: "ifeval_constraints",
      prompt,
      answer: JSON.stringify(constraints),
      meta: { dynamic: true, constraints },
    };
  }

  if (ds === "arc") {
    // Deterministic multi-step algorithmic state trace (tests pure reasoning, zero lookup)
    const x0 = 7 + randInt(15);
    const y0 = 4 + randInt(12);
    const a = 2 + randInt(4);
    const b = 3 + randInt(7);
    const mod = 11 + randInt(9);
    const x1 = x0 * a + b;
    const y1 = y0 + (x1 % mod);
    const x2 = x1 - y1;
    const finalVal = x2 * 2 + (y1 % 5);
    const prompt = [
      "请严格按顺序模拟以下状态机计算过程，并给出最终输出的整数值：",
      `初始值：x = ${x0}，y = ${y0}`,
      `步骤 1：令 x = x * ${a} + ${b}`,
      `步骤 2：令 y = y + (x mod ${mod})（其中 mod 表示非负取余）`,
      `步骤 3：令 x = x - y`,
      `步骤 4：输出 result = x * 2 + (y mod 5)`,
      "请将最终整数结果放在 \\boxed{} 中。",
    ].join("\n");
    return {
      dataset: "arc",
      probe_kind: "dynamic",
      scorer: "math_last_number",
      prompt,
      answer: String(finalVal),
      meta: { dynamic: true, template: "state_trace" },
    };
  }

  // Dynamic multi-step math word problem (gsm8k)
  const variant = randInt(2);
  if (variant === 0) {
    const names = ["林晓", "陈宇", "周明", "苏然", "陆瑶"];
    const items = ["定制机械键盘", "便携固态硬盘", "智能降噪耳机", "碳纤维三脚架"];
    const name = pick(names, randInt);
    const item = pick(items, randInt);
    const qty = 6 + randInt(9); // 6..14
    const unitPrice = (12 + randInt(18)) * 10; // 120..290
    const discountPct = pick([10, 15, 20], randInt);
    const shipping = (3 + randInt(7)) * 5; // 15..45
    const refundCount = 1 + randInt(2); // 1..2
    const discountedUnit = (unitPrice * (100 - discountPct)) / 100;
    const total = (qty - refundCount) * discountedUnit + shipping;
    const prompt = `${name}为工作室采购 ${qty} 件「${item}」，单价 ${unitPrice} 元，商家对商品总价给予 ${discountPct}% 的折扣（即按 ${100 - discountPct}% 结算），另收固定运费 ${shipping} 元。收货后发现有 ${refundCount} 件外观瑕疵并按折后单价全额退货（运费不退）。请问${name}最终实际支付了多少元？请将最终数字放在 \\boxed{} 中。`;
    return {
      dataset: "gsm8k",
      probe_kind: "dynamic",
      scorer: "math_last_number",
      prompt,
      answer: String(total),
      meta: { dynamic: true, template: "procurement_refund" },
    };
  }

  const speedA = 50 + randInt(6) * 5; // 50..75
  const speedB = 60 + randInt(6) * 5; // 60..85
  const hoursBefore = 1 + randInt(2); // 1..2
  const meetHours = 2 + randInt(4); // 2..5
  const totalDist = speedA * hoursBefore + (speedA + speedB) * meetHours;
  const prompt = `甲、乙两列货运列车分别从 A、B 两站相向而行。甲车先从 A 站出发，以每小时 ${speedA} 公里的速度行驶 ${hoursBefore} 小时后，乙车才从 B 站出发，以每小时 ${speedB} 公里的速度相向而行。乙车出发后又经过 ${meetHours} 小时两车恰好相遇。请问 A、B 两站之间的铁路总距离是多少公里？请将最终数字放在 \\boxed{} 中。`;
  return {
    dataset: "gsm8k",
    probe_kind: "dynamic",
    scorer: "math_last_number",
    prompt,
    answer: String(totalDist),
    meta: { dynamic: true, template: "train_meeting" },
  };
}

// --- 3. Multi-Turn Split Probe (Defeats Single-Turn Fingerprinting & Detects Context Truncation) ---
export function generateMultiTurnSplitProbe(randInt = defaultRandInt) {
  const variant = randInt(2);
  if (variant === 0) {
    // 3-turn Warehouse Inventory Cross-Turn Reconciliation
    const skuA = `SKU-${100 + randInt(900)}`;
    const skuB = `SKU-${100 + randInt(900)}`;
    const initA = 120 + randInt(80);
    const initB = 90 + randInt(60);
    const shipA = 25 + randInt(35);
    const restockA = 15 + randInt(30);
    const transferBtoA = 10 + randInt(20);
    const damageA = 3 + randInt(9);
    const finalA = initA - shipA + restockA + transferBtoA - damageA;

    return {
      dataset: "gsm8k",
      probe_kind: "multiturn_split",
      scorer: "math_last_number",
      turns: [
        `我们正在核对本季度的仓储备忘录，请先记住以下初始台账：主仓 ${skuA} 初始库存为 ${initA} 箱，${skuB} 初始库存为 ${initB} 箱。请简短回复「台账已记录」，等待后续变动通知。`,
        `最新物流变动补充：主仓发出了 ${shipA} 箱 ${skuA}，随后供应商补货入库 ${restockA} 箱 ${skuA}；另外从备用线调拨了 ${transferBtoA} 箱同规格货品补入 ${skuA}，质检时发现其中有 ${damageA} 箱破损报废。请简短回复「变动已更新」。`,
        `请综合前面两轮记录的初始库存与全部变动，计算当前主仓 ${skuA} 的准确剩余箱数，并将最终整数放在 \\boxed{} 中。`,
      ],
      prompt: `[3轮拆分上下文核对] ${skuA} 初始 ${initA} -> 变更后结算`,
      answer: String(finalA),
      meta: { dynamic: true, multiturn: true, turns_count: 3, template: "inventory_split" },
    };
  }

  // 3-turn Project Budget Revision Split
  const team = pick(["北极星研发组", "星辰基础设施组", "青松数据平台组"], randInt);
  const baseCompute = (40 + randInt(30)) * 100; // 4000..6900
  const baseStorage = (15 + randInt(15)) * 100; // 1500..2900
  const extraGpu = (10 + randInt(20)) * 100; // 1000..2900
  const discountPct = pick([10, 20], randInt);
  const rebate = (2 + randInt(6)) * 100; // 200..700
  const finalBudget =
    ((baseCompute + extraGpu) * (100 - discountPct)) / 100 + baseStorage - rebate;

  return {
    dataset: "gsm8k",
    probe_kind: "multiturn_split",
    scorer: "math_last_number",
    turns: [
      `请协助跟踪「${team}」的月度云资源预算。第一批基础报价如下：算力基础费用 ${baseCompute} 元，对象存储费用 ${baseStorage} 元。请先简短回复「已收到基础报价」。`,
      `审批补充说明：由于新增推理节点，算力费用在基础报价上再追加 ${extraGpu} 元，且云厂商对【合并后的全部算力费用】给予 ${discountPct}% 折扣（存储费用不打折）；另外财务返还一笔 ${rebate} 元的代金券直接抵扣总账单。请先简短回复「已记录审批变更」。`,
      `请结合前两轮的全部报价、折扣规则与代金券抵扣，算出「${team}」本月最终净支出多少元，并将最终数字放在 \\boxed{} 中。`,
    ],
    prompt: `[3轮拆分预算核对] ${team} 预算修订`,
    answer: String(finalBudget),
    meta: { dynamic: true, multiturn: true, turns_count: 3, template: "budget_split" },
  };
}
