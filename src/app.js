const $ = (s) => document.querySelector(s),
  $$ = (s) => [...document.querySelectorAll(s)],
  esc = (s) =>
    String(s ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;"),
  date = (t) => new Date(t * 1000).toLocaleString("sv-SE"),
  pct = (n) => (100 * n).toFixed(1) + "%",
  score = (n) => Number(n).toFixed(2),
  delta = (n) => (n > 0 ? "+" : "") + score(n) + " 分";

const LOCAL_ST_KEY = "relaybench_selftest_history";
const USER_TOKEN_KEY = "relaybench_user_token";
const ADMIN_TOKEN_KEY = "relaybench_admin_token";
const ADMIN_PRESET_COOKIE = "relaybench_admin_presets";
const MODEL_CACHE_INDEX_COOKIE = "relaybench_mc_idx";
const MODEL_CACHE_PREFIX = "relaybench_mc_";
const MODEL_CACHE_MAX_SITES = 3;
const MODEL_CACHE_MAX_BYTES = 3400;
const CMP_COLORS = ["#7492ff", "#22c55e", "#f5a524", "#e879f9"];

function shortUrlKey(url) {
  let h = 2166136261;
  for (let i = 0; i < url.length; i++) {
    h ^= url.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36).slice(0, 8);
}

function normCacheUrl(raw) {
  try {
    return normalizeBaseUrl(raw).toLowerCase();
  } catch {
    return "";
  }
}

function readModelCacheIndex() {
  try {
    const raw = readCookie(MODEL_CACHE_INDEX_COOKIE);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((x) => x && typeof x.k === "string" && typeof x.u === "string")
      : [];
  } catch {
    return [];
  }
}

function loadModelCache(rawUrl) {
  const u = normCacheUrl(rawUrl);
  if (!u) return null;
  const idx = readModelCacheIndex();
  const entry = idx.find((x) => x.u === u);
  if (!entry) return null;
  const packed = readCookie(`${MODEL_CACHE_PREFIX}${entry.k}`);
  if (!packed) return null;
  const list = packed.split("*").filter(Boolean);
  if (!list.length) return null;
  return {
    url: u,
    models: list,
    total: Number(entry.n) || list.length,
    fetched_at: Number(entry.t) || 0,
    truncated: (Number(entry.n) || list.length) > list.length,
  };
}

function saveModelCache(rawUrl, modelIds, priorityModel = "") {
  // Stores ONLY public model IDs per base_url in local Cookie — NEVER stores API Key!
  const u = normCacheUrl(rawUrl);
  if (!u) return null;
  const cleanSet = new Set();
  for (const id of modelIds || []) {
    const s = String(id || "").trim().replaceAll("*", "");
    if (s && s.length <= 120) cleanSet.add(s);
  }
  const allIds = [...cleanSet].sort((a, b) => a.localeCompare(b));
  if (!allIds.length) return null;

  // If list exceeds single-cookie byte budget, prioritize models matching current model prefix first
  const prioPrefix = parseModelEffort(priorityModel).base.replace(/-(low|medium|high|xhigh|max)$/i, "").toLowerCase();
  const ordered = prioPrefix
    ? [
        ...allIds.filter((id) => id.toLowerCase().startsWith(prioPrefix)),
        ...allIds.filter((id) => !id.toLowerCase().startsWith(prioPrefix)),
      ]
    : allIds;

  const kept = [];
  let encodedLen = 0;
  for (const id of ordered) {
    const part = encodeURIComponent(id);
    const add = (kept.length ? 1 : 0) + part.length;
    if (encodedLen + add > MODEL_CACHE_MAX_BYTES) break;
    kept.push(id);
    encodedLen += add;
  }
  if (!kept.length) return null;
  kept.sort((a, b) => a.localeCompare(b));

  const k = shortUrlKey(u);
  const nowSec = Math.floor(Date.now() / 1000);
  writeCookie(`${MODEL_CACHE_PREFIX}${k}`, kept.join("*"));

  const prev = readModelCacheIndex().filter((x) => x.u !== u && x.k !== k);
  const next = [{ k, u, t: nowSec, n: allIds.length }, ...prev];
  const evicted = next.slice(MODEL_CACHE_MAX_SITES);
  for (const old of evicted) {
    writeCookie(`${MODEL_CACHE_PREFIX}${old.k}`, "", 0);
  }
  writeCookie(
    MODEL_CACHE_INDEX_COOKIE,
    JSON.stringify(next.slice(0, MODEL_CACHE_MAX_SITES)),
  );
  return {
    url: u,
    models: kept,
    total: allIds.length,
    fetched_at: nowSec,
    truncated: allIds.length > kept.length,
  };
}

function readCookie(name) {
  const prefix = `${name}=`;
  for (const part of document.cookie.split(";")) {
    const trimmed = part.trim();
    if (trimmed.startsWith(prefix)) {
      try {
        return decodeURIComponent(trimmed.slice(prefix.length));
      } catch {
        return "";
      }
    }
  }
  return "";
}

function writeCookie(name, value, maxAgeSec = 31536000) {
  const secureFlag = location.protocol === "https:" ? "; Secure" : "";
  document.cookie = `${name}=${encodeURIComponent(value)}; path=/; max-age=${maxAgeSec}; SameSite=Strict${secureFlag}`;
}

function sanitizeAdminPreset(raw) {
  // Mode-agnostic test preset saved strictly in local browser Cookie (SameSite=Strict);
  // does NOT distinguish official vs relay self-test, and is never sent to RelayBench backend APIs.
  const protocol = ["chat", "responses", "anthropic"].includes(raw?.protocol)
    ? raw.protocol
    : "chat";
  const count = Math.max(10, Math.min(50, Number(raw?.count) || 25));
  const maxTokens = Math.max(32, Math.min(32768, Number(raw?.max_tokens) || 8000));
  const timeout = Math.max(5, Math.min(180, Number(raw?.timeout) || 45));
  const stationName = String(raw?.station_name || "").trim().slice(0, 120);
  const reqModel = String(raw?.requested_model || "").trim().slice(0, 120);
  const apiKey = String(raw?.api_key || "").trim().slice(0, 256);
  const defaultLabel =
    [stationName || "自测配置", reqModel]
      .filter(Boolean)
      .join(" · ") || "未命名配置";
  return {
    id: String(raw?.id || Math.random().toString(36).slice(2, 10)).slice(0, 16),
    name: String(raw?.name || defaultLabel).trim().slice(0, 48),
    station_id:
      raw?.station_id == null || raw?.station_id === ""
        ? null
        : Number(raw.station_id),
    station_name: stationName,
    base_url: String(raw?.base_url || "").trim().slice(0, 200),
    protocol,
    requested_model: reqModel,
    target_model: String(raw?.target_model || "").trim().slice(0, 120),
    api_key: apiKey,
    edition: String(raw?.edition || "Standard 01").trim().slice(0, 120),
    count,
    max_tokens: maxTokens,
    timeout,
    stream: raw?.stream !== false,
    efforts: normalizeEfforts(raw?.efforts),
    saved_at: Number(raw?.saved_at) || Math.floor(Date.now() / 1000),
  };
}

function maskKeyPreview(k) {
  const s = String(k || "").trim();
  if (!s) return "";
  if (s.length <= 8) return "••••";
  return `${s.slice(0, 4)}…${s.slice(-4)}`;
}

function loadAdminPresets() {
  try {
    const raw = readCookie(ADMIN_PRESET_COOKIE);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(sanitizeAdminPreset) : [];
  } catch {
    return [];
  }
}

function saveAdminPresets(list) {
  const clean = list.map(sanitizeAdminPreset);
  if (!clean.length) {
    writeCookie(ADMIN_PRESET_COOKIE, "", 0);
    return { count: 0, truncated: false };
  }
  let candidate = clean.slice(0, 10);
  while (
    candidate.length > 0 &&
    encodeURIComponent(JSON.stringify(candidate)).length > 3600
  ) {
    candidate = candidate.slice(0, candidate.length - 1);
  }
  if (!candidate.length) {
    throw Error("单条配置过长，超出本机 Cookie 容量限制（约 4KB）");
  }
  writeCookie(ADMIN_PRESET_COOKIE, JSON.stringify(candidate));
  return { count: candidate.length, truncated: candidate.length < clean.length };
}

function upsertAdminPreset(preset) {
  const clean = sanitizeAdminPreset(preset);
  const existing = loadAdminPresets().filter(
    (x) => x.id !== clean.id && x.name !== clean.name,
  );
  const res = saveAdminPresets([clean, ...existing]);
  return { preset: clean, ...res };
}

async function copyText(str) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(str);
    return;
  }
  const ta = document.createElement("textarea");
  ta.value = str;
  ta.style.position = "fixed";
  ta.style.opacity = "0";
  document.body.appendChild(ta);
  ta.select();
  document.execCommand("copy");
  ta.remove();
}

const DATASET_LABELS = {
  gsm8k: "数学推理 (MATH-500/少量AIME)",
  mmlu: "综合知识 (SuperGPQA/MMLU-Pro)",
  ceval: "中文高阶 (C-Eval)",
  arc: "科学逻辑 (SuperGPQA/少量GPQA)",
  ifeval: "指令遵循 (IFEval 2–4约束)",
  logic: "逻辑与代码追踪",
};

let data,
  bankInfo = { total: 0, datasets: [] },
  currentUser = null,
  userToken = (() => {
    try {
      return localStorage.getItem(USER_TOKEN_KEY) || "";
    } catch {
      return "";
    }
  })(),
  model = "",
  baseModel = "",
  focus = "",
  station,
  dialIndex = 0,
  dialExpanded = false,
  radarShowRelay = true,
  radarShowOfficial = true,
  boardView = "stations",
  boardFilter = "all",
  boardSearch = "",
  boardPage = 1,
  boardPageSize = 10,
  scatterFocusId = null,
  showPareto = true,
  compareIds = [],
  compareTierKeys = [],
  expandedStationKeys = new Set(),
  expandedModelGroups = new Set(),
  activeDrawerTierByKey = new Map(),
  modelGroups = [],
  modelBoardList = [],
  stTab = "community",
  stPage = 1,
  stPageSize = 10,
  communitySelfTests = { items: [], total: 0, page: 1, page_size: 10, total_pages: 1 },
  adminTab = "selftests",
  adminStStatus = "",
  adminStPage = 1,
  adminStPageSize = 6,
  adminRunsType = "",
  adminRunsPage = 1,
  adminRunsPageSize = 8,
  adminStationStatus = "",
  adminStationPage = 1,
  activeSelfTestAbort = null,
  token = (() => {
    try {
      return localStorage.getItem(ADMIN_TOKEN_KEY) || "";
    } catch {
      return "";
    }
  })(),
  models = [],
  all = [],
  rankedList = [];

async function call(path, b) {
  const headers = {};
  if (userToken) headers["x-user-token"] = userToken;
  if (token) headers["Authorization"] = "Bearer " + token;
  if (b) headers["Content-Type"] = "application/json";
  const r = await fetch(
    "/" + path,
    b
      ? { method: "POST", headers, body: JSON.stringify(b) }
      : { headers },
  );
  const v = await r.json().catch(() => ({}));
  if (!r.ok) throw Error(v.error || `HTTP ${r.status}`);
  return v;
}

function setAdminToken(tok) {
  token = String(tok || "").trim();
  try {
    if (token) localStorage.setItem(ADMIN_TOKEN_KEY, token);
    else localStorage.removeItem(ADMIN_TOKEN_KEY);
  } catch {}
}

function setUserSession(tok, user) {
  userToken = tok || "";
  currentUser = user || null;
  try {
    if (userToken) localStorage.setItem(USER_TOKEN_KEY, userToken);
    else localStorage.removeItem(USER_TOKEN_KEY);
  } catch {}
  syncAuthBtn();
}

function syncAuthBtn() {
  const btn = $("#auth-btn");
  if (!btn) return;
  if (currentUser?.is_admin) {
    btn.textContent = "管理员 · 不限额";
    btn.title = "管理员模式：无提交限额与 IP 限流";
  } else if (currentUser) {
    btn.textContent = `${currentUser.username} · ${currentUser.daily_remaining}/${currentUser.daily_limit}`;
    btn.title = `${currentUser.email}（今日剩余自测提交 ${currentUser.daily_remaining}/${currentUser.daily_limit} 次）`;
  } else {
    btn.textContent = "登录 / 注册";
    btn.title = "注册登录后即可发起前端自测";
  }
}

function renderPager(el, { page, totalPages, total, pageSize, pageSizes = [10, 20, 50], onPage, onSize, unit = "条" }) {
  if (!el) return;
  if (!total || total <= 0) {
    el.innerHTML = "";
    return;
  }
  const tp = Math.max(1, totalPages || Math.ceil(total / pageSize));
  const cur = Math.max(1, Math.min(tp, page));
  const pages = [];
  for (let i = 1; i <= tp; i++) {
    if (i === 1 || i === tp || Math.abs(i - cur) <= 1) pages.push(i);
    else if (pages.at(-1) !== "...") pages.push("...");
  }
  el.innerHTML = `
    <span>共 ${total} ${esc(unit)} · 第 ${cur} / ${tp} 页</span>
    <div class="pager-btns">
      <button type="button" class="pager-btn" data-pg="${cur - 1}" ${cur <= 1 ? "disabled" : ""}>‹ 上一页</button>
      ${pages
        .map((p) =>
          p === "..."
            ? `<span class="pager-ellipsis">…</span>`
            : `<button type="button" class="pager-btn ${p === cur ? "active" : ""}" data-pg="${p}">${p}</button>`,
        )
        .join("")}
      <button type="button" class="pager-btn" data-pg="${cur + 1}" ${cur >= tp ? "disabled" : ""}>下一页 ›</button>
      ${
        onSize
          ? `<select class="pager-size" aria-label="每页条数">${pageSizes
              .map((sz) => `<option value="${sz}" ${sz === pageSize ? "selected" : ""}>${sz} ${esc(unit)}/页</option>`)
              .join("")}</select>`
          : ""
      }
    </div>
  `;
  el.onclick = (e) => {
    const btn = e.target.closest("button[data-pg]");
    if (!btn || btn.disabled) return;
    const next = Number(btn.dataset.pg);
    if (next >= 1 && next <= tp && next !== cur) onPage(next);
  };
  const sel = el.querySelector(".pager-size");
  if (sel && onSize) {
    sel.onchange = () => onSize(Number(sel.value));
  }
}

const modal = $("dialog"),
  article = modal.querySelector("article"),
  msg = $("#message"),
  edition = $("#edition");

function closeModal() {
  if (activeSelfTestAbort) {
    activeSelfTestAbort.abort();
    activeSelfTestAbort = null;
  }
  const pwd = article.querySelector('input[type="password"]');
  if (pwd) pwd.value = "";
  article.innerHTML = "";
  modal.close();
}

$("#close").onclick = closeModal;
modal.addEventListener("cancel", () => {
  if (activeSelfTestAbort) {
    activeSelfTestAbort.abort();
    activeSelfTestAbort = null;
  }
  const pwd = article.querySelector('input[type="password"]');
  if (pwd) pwd.value = "";
});

function show(html) {
  article.innerHTML = html;
  msg.textContent = "";
  modal.showModal();
}

window.addEventListener("unhandledrejection", (e) => {
  const text = e.reason?.message || String(e.reason || "操作失败");
  if (modal.open) msg.textContent = text;
  else alert(text);
});

// --- Theme Switch ---
function syncThemeIcon() {
  const cur = document.documentElement.getAttribute("data-theme") || "dark";
  $("#theme-toggle").textContent = cur === "dark" ? "☀" : "☾";
}
syncThemeIcon();
$("#theme-toggle").onclick = () => {
  const cur = document.documentElement.getAttribute("data-theme") || "dark";
  const next = cur === "dark" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  try {
    localStorage.setItem("relaybench_theme", next);
  } catch {}
  syncThemeIcon();
  render();
};

// --- Local Self-Test Storage (STRICTLY SANITIZED, NEVER STORES KEY) ---
function loadLocalSelfTests() {
  try {
    const raw = JSON.parse(localStorage.getItem(LOCAL_ST_KEY) || "[]");
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}
function saveLocalSelfTest(record) {
  if (!currentUser?.is_admin) return;
  const list = loadLocalSelfTests().filter((x) => x.id !== record.id);
  list.unshift(record);
  try {
    localStorage.setItem(LOCAL_ST_KEY, JSON.stringify(list.slice(0, 30)));
  } catch {}
}

async function loadSelfTests(page = stPage, pageSize = stPageSize) {
  if (!currentUser?.is_admin) {
    renderSelfTestHistory();
    return;
  }
  stPage = page;
  stPageSize = pageSize;
  const res = await call(
    `selftests?page=${encodeURIComponent(page)}&page_size=${encodeURIComponent(pageSize)}`,
  ).catch(() => ({ items: [], total: 0, page: 1, page_size: pageSize, total_pages: 1 }));
  communitySelfTests = Array.isArray(res)
    ? { items: res, total: res.length, page: 1, page_size: pageSize, total_pages: 1 }
    : res;
  renderSelfTestHistory();
}

// --- Core Data Loading ---
async function load() {
  const [boardData, bank, me] = await Promise.all([
    call("data"),
    call("quiz/bank").catch(() => ({ total: 0, datasets: [] })),
    call("auth/me").catch(() => ({ user: null })),
  ]);
  data = boardData;
  if (me?.user) {
    currentUser = me.user;
  } else {
    setUserSession("", null);
  }
  syncAuthBtn();
  if (currentUser?.is_admin) {
    const stData = await call(
      `selftests?page=${stPage}&page_size=${stPageSize}`,
    ).catch(() => ({
      items: [],
      total: 0,
      page: 1,
      page_size: stPageSize,
      total_pages: 1,
    }));
    communitySelfTests = Array.isArray(stData)
      ? { items: stData, total: stData.length, page: 1, page_size: stPageSize, total_pages: 1 }
      : stData;
  } else {
    communitySelfTests = { items: [], total: 0, page: 1, page_size: stPageSize, total_pages: 1 };
  }
  bankInfo = bank && Array.isArray(bank.datasets) ? bank : { total: 0, datasets: [] };
  if ($("#bank-meta")) {
    $("#bank-meta").textContent = bankInfo.total
      ? `公开题库：${bankInfo.total} 题（${bankInfo.datasets.map((d) => `${d.dataset} ${d.count}`).join(" / ")}）${bankInfo.has_private_guard ? ` · 私有防作弊库 ${bankInfo.private_count} 题（Merkle #${String(bankInfo.private_merkle_root || "").slice(0, 10)}）· 选项重排 + 动态题 + 多轮拆分` : ""}`
      : "题库为空";
  }
  $("#mode").textContent = data.demo ? "演示数据" : "";
  const old = edition.value;
  edition.innerHTML = [...new Set(data.suites.map((s) => s.edition))]
    .reverse()
    .map((s) => `<option>${esc(s)}</option>`)
    .join("");
  if (old && [...edition.options].some((o) => o.value === old))
    edition.value = old;
  render();
  renderSelfTestHistory();
}

const EFFORT_DISPLAY_ORDER = ["low", "medium", "high", "xhigh", "max", "default"];

function groupModelsByBase(modelList) {
  const map = new Map();
  for (const m of modelList) {
    const parsed = parseModelEffort(m);
    const eff = parsed.effort || "default";
    if (!map.has(parsed.base)) map.set(parsed.base, []);
    const arr = map.get(parsed.base);
    if (!arr.some((x) => x.model === m)) arr.push({ model: m, effort: eff });
  }
  return [...map.entries()].map(([base, variants]) => ({
    base,
    variants: variants.sort(
      (a, b) =>
        EFFORT_DISPLAY_ORDER.indexOf(a.effort) - EFFORT_DISPLAY_ORDER.indexOf(b.effort),
    ),
  }));
}

function syncUrlTierParams() {
  try {
    const u = new URL(location.href);
    if (expandedModelGroups.size) {
      u.searchParams.set("expanded", [...expandedModelGroups].join(","));
    } else {
      u.searchParams.delete("expanded");
    }
    if (compareTierKeys.length) {
      u.searchParams.set("compare", compareTierKeys.join(","));
    } else {
      u.searchParams.delete("compare");
    }
    history.replaceState(null, "", u.pathname + u.search + u.hash);
  } catch {}
}

(() => {
  try {
    const sp = new URLSearchParams(location.search);
    const exp = sp.get("expanded");
    if (exp) {
      for (const item of exp.split(",")) {
        const clean = item.trim();
        if (clean) expandedModelGroups.add(clean);
      }
      if (expandedModelGroups.size) boardView = "models";
    }
    const cmp = sp.get("compare");
    if (cmp) {
      for (const item of cmp.split(",")) {
        const clean = item.trim();
        if (clean && compareTierKeys.length < 4 && !compareTierKeys.includes(clean)) {
          compareTierKeys.push(clean);
        }
      }
      if (compareTierKeys.length && !exp) boardView = "models";
    }
  } catch {}
})();

edition.onchange = () => {
  model = baseModel = focus = "";
  dialIndex = 0;
  boardPage = 1;
  expandedStationKeys.clear();
  render();
};

// --- Metrics Helpers ---
function stationDims(r) {
  const req = Math.max(1, r.requests || 1);
  const truncRate = (r.truncations || 0) / req;
  const anomRate = (r.anomalies || 0) / req;
  const failRate = (r.failures || 0) / req;
  const issueRate = Math.min(1, truncRate + anomRate + failRate);
  return [
    { key: "grade", label: model ? "模型得分" : "综合得分", val: r.grade ?? 0 },
    { key: "ok", label: "正常完成率", val: Math.max(0, (1 - issueRate) * 100) },
    { key: "trunc", label: "防截断表现", val: Math.max(0, (1 - truncRate) * 100) },
    { key: "anom", label: "结束规范率", val: Math.max(0, (1 - anomRate) * 100) },
    { key: "avail", label: "请求可用率", val: Math.max(0, (1 - failRate) * 100) },
  ];
}

function computeAlerts(list) {
  const alerts = [];
  for (const r of list) {
    const req = Math.max(1, r.requests || 1);
    const issueRate = ((r.truncations || 0) + (r.anomalies || 0) + (r.failures || 0)) / req;
    const failRate = (r.failures || 0) / req;
    const ref = model ? reference(r.ended_at) : null;
    const gap = ref && r.grade != null ? r.grade - ref.score : null;
    if (issueRate >= 0.05 || (gap != null && gap <= -12)) {
      alerts.push({
        station_id: r.station_id,
        name: r.name,
        grade: r.grade,
        issueRate,
        failRate,
        gap,
        reason:
          gap != null && gap <= -12
            ? `低于官方对照 ${Math.abs(gap).toFixed(1)} 分`
            : `异常/失败率 ${pct(issueRate)}`,
      });
    }
  }
  return alerts.sort((a, b) => b.issueRate - a.issueRate);
}

const metrics = (r) => {
  const req = Math.max(1, r.requests || 1);
  const rateCls = (v) => (v >= 0.08 ? "rate-bad" : v >= 0.03 ? "rate-warn" : "");
  const avgTok = r.known_tokens != null && r.tested ? Math.round(r.known_tokens / r.tested) : null;
  return `<td>${r.tested}</td><td title="已知输入 ${r.known_input ?? "—"} / 输出 ${r.known_output ?? "—"}">${r.known_tokens?.toLocaleString() ?? "—"}<small>${avgTok ? `均 ${avgTok}/题 · ` : ""}覆盖 ${r.usage_count}/${r.requests}</small></td>${["truncations", "anomalies", "failures"]
    .map((k) => {
      const rate = (r[k] || 0) / req;
      return `<td class="${rateCls(rate)}">${pct(rate)}<small>${r[k]} / ${r.requests}</small></td>`;
    })
    .join("")}<td>${date(r.ended_at).slice(5, 16)}</td>`;
};

const head =
  "<th>样本</th><th>已知 Token</th><th>截断率</th><th>结束异常率</th><th>失败率</th><th>测试结束</th>";

function render() {
  const same = (r) => r.edition === edition.value;
  models = data.suites.filter(same).map((s) => s.model);
  modelGroups = groupModelsByBase(models);
  all = data.runs.filter(same);
  if (baseModel && !modelGroups.some((g) => g.base === baseModel)) {
    baseModel = "";
    model = "";
  }
  if (model && !models.includes(model)) model = "";
  if (!models.includes(focus)) focus = models[0] || "";

  // Sync board view switcher pills
  for (const b of $$("#board-view-mode button")) {
    b.classList.toggle("active", b.dataset.bview === boardView);
  }
  if ($("#board-filter")) {
    $("#board-filter").classList.toggle("hidden", boardView === "models");
  }
  if ($("#board-search")) {
    $("#board-search").placeholder =
      boardView === "models" ? "搜索模型或档位…" : "搜索中转站或域名…";
  }

  // Model Tabs (grouped by base model; single-tier models keep exact name for clean UX)
  $("#tabs").innerHTML = [
    `<button class="${!baseModel ? "active" : ""}" data-base="">综合排行</button>`,
    ...modelGroups.map(
      (g) =>
        `<button class="${baseModel === g.base ? "active" : ""}" data-base="${esc(g.base)}">${esc(g.base)}${g.variants.length > 1 ? `<span class="tab-tier-count">${g.variants.length} 档</span>` : ""}</button>`,
    ),
  ].join("");

  $("#tabs").onclick = (e) => {
    const btn = e.target.closest("button[data-base]");
    if (!btn) return;
    const pickedBase = btn.dataset.base || "";
    baseModel = pickedBase;
    if (!pickedBase) {
      model = "";
    } else {
      const grp = modelGroups.find((g) => g.base === pickedBase);
      if (grp && grp.variants.length === 1) {
        model = grp.variants[0].model;
        focus = model;
      } else if (grp) {
        model = "";
        const defVar = grp.variants.find((v) => v.effort === "default") || grp.variants[0];
        if (defVar) focus = defVar.model;
      }
    }
    dialIndex = 0;
    boardPage = 1;
    render();
  };

  // Effort Sub-Bar when a multi-tier base model is selected in station view
  const activeGroup = baseModel
    ? modelGroups.find((g) => g.base === baseModel)
    : null;
  const subbar = $("#effort-subbar");
  if (subbar) {
    if (boardView === "stations" && activeGroup && activeGroup.variants.length > 1) {
      subbar.classList.remove("hidden");
      const allStationIdsInScope = [...new Set(all.map((r) => r.station_id))];
      const allExpanded =
        allStationIdsInScope.length > 0 &&
        allStationIdsInScope.every((sid) => expandedStationKeys.has(`${sid}|${baseModel}`));
      subbar.innerHTML = `
        <div class="effort-subbar-pills">
          <span class="sub" style="font-size:12px;font-weight:600">${esc(baseModel)} · 智能档位：</span>
          <button type="button" class="effort-sub-btn ${!model ? "active" : ""}" data-effort-model="">合并各档（最高分代表 · 可展开）</button>
          ${activeGroup.variants
            .map(
              (v) =>
                `<button type="button" class="effort-sub-btn ${model === v.model ? "active" : ""}" data-effort-model="${esc(v.model)}">${esc(v.effort === "default" ? "default (默认)" : v.effort)}</button>`,
            )
            .join("")}
        </div>
        ${
          !model
            ? `<button type="button" class="chip-btn" id="toggle-all-station-tiers">${allExpanded ? "收起全部档位 ⌃" : "展开全部档位 ⌄"}</button>`
            : ""
        }
      `;
      subbar.onclick = (e) => {
        const eb = e.target.closest("[data-effort-model]");
        if (eb) {
          model = eb.dataset.effortModel || "";
          if (model) focus = model;
          dialIndex = 0;
          boardPage = 1;
          render();
          return;
        }
        if (e.target.id === "toggle-all-station-tiers") {
          if (allExpanded) {
            for (const sid of allStationIdsInScope)
              expandedStationKeys.delete(`${sid}|${baseModel}`);
          } else {
            for (const sid of allStationIdsInScope)
              expandedStationKeys.add(`${sid}|${baseModel}`);
          }
          render();
        }
      };
    } else {
      subbar.classList.add("hidden");
      subbar.innerHTML = "";
    }
  }

  // Latest complete run per (station_id, model) across the active edition
  const latestAll = new Map();
  for (const r of all) latestAll.set(r.station_id + "|" + r.model, r);

  // Build station-level ranked list according to current (baseModel, model) filter
  const activeVariants = activeGroup ? activeGroup.variants.map((v) => v.model) : null;
  const scopedRuns = [...latestAll.values()].filter((r) => {
    if (model) return r.model === model;
    if (activeVariants) return activeVariants.includes(r.model);
    return true;
  });
  const groups = Map.groupBy(scopedRuns, (r) => r.station_id);
  const isMergedBaseMode = Boolean(activeGroup && activeGroup.variants.length > 1 && !model);

  const list = [...groups.values()]
    .map((g) => {
      if (isMergedBaseMode) {
        // Pick the station's highest-scoring effort tier as representative (ModelDial style)
        const sortedTiers = [...g].sort((a, b) => {
          const ea = parseModelEffort(a.model).effort || "default";
          const eb = parseModelEffort(b.model).effort || "default";
          return EFFORT_DISPLAY_ORDER.indexOf(ea) - EFFORT_DISPLAY_ORDER.indexOf(eb);
        });
        const bestRun = sortedTiers.reduce((best, cur) =>
          (cur.grade ?? -1) > (best.grade ?? -1) ? cur : best,
        );
        const bestEffort = parseModelEffort(bestRun.model).effort || "default";
        const issue_rate =
          ((bestRun.truncations || 0) + (bestRun.anomalies || 0) + (bestRun.failures || 0)) /
          Math.max(1, bestRun.requests || 1);
        return {
          ...bestRun,
          coverage: sortedTiers.length,
          complete: true,
          issue_rate,
          best_effort: bestEffort,
          best_model: bestRun.model,
          tier_runs: sortedTiers,
        };
      }

      const v = {
        ...g.at(-1),
        coverage: g.length,
        ended_at: Math.max(...g.map((r) => r.ended_at)),
      };
      for (const key of [
        "grade",
        "tested",
        "known_tokens",
        "known_input",
        "known_output",
        "requests",
        "usage_count",
        "truncations",
        "anomalies",
        "failures",
      ]) {
        const vals = g.map((r) => r[key]).filter((x) => x != null);
        v[key] = vals.length ? vals.reduce((a, b) => a + b) : null;
      }
      v.grade /= g.length;
      v.complete = Boolean(model) || g.length === models.length;
      v.issue_rate =
        ((v.truncations || 0) + (v.anomalies || 0) + (v.failures || 0)) /
        Math.max(1, v.requests || 1);
      // In overall view, attach multi-tier base groups that this station has tested
      if (!baseModel) {
        v.multi_tier_groups = modelGroups
          .filter((mg) => mg.variants.length > 1)
          .map((mg) => ({
            base: mg.base,
            runs: mg.variants
              .map((vr) => latestAll.get(`${v.station_id}|${vr.model}`))
              .filter(Boolean),
          }))
          .filter((mg) => mg.runs.length > 1);
      }
      return v;
    })
    .sort((a, b) => (b.complete ? b.grade : -1) - (a.complete ? a.grade : -1));

  rankedList = list;
  modelBoardList = buildModelBoardData(latestAll);
  if (!groups.has(station)) station = list[0]?.station_id;
  if (!list.some((r) => r.station_id === scatterFocusId))
    scatterFocusId = list[0]?.station_id ?? null;

  renderAlerts(list);
  renderHeroAndDial(list);
  if (boardView === "models") renderModelLeaderboard(modelBoardList);
  else renderLeaderboard(list);
  chart();
  renderScatter(list);
  renderCompareDock();
}

function buildModelBoardData(latestAll) {
  const ed = edition.value;
  const stProfiles = data?.profiles?.stations || {};
  const offProfiles = data?.profiles?.official || {};
  const runsArr = [...latestAll.values()];

  return modelGroups
    .map((g) => {
      const tiers = g.variants
        .map((v) => {
          const rs = runsArr.filter((r) => r.model === v.model);
          const offProf = offProfiles[`${ed}|${v.model}`] || null;
          const offManual = (data.official || [])
            .filter((o) => o.edition === ed && o.model === v.model)
            .at(-1);
          const officialScore = offProf?.score ?? offManual?.score ?? null;

          const grade = rs.length
            ? rs.reduce((a, r) => a + r.grade, 0) / rs.length
            : officialScore;
          if (grade == null) return null;

          const dims = {};
          for (const ax of EVAL_RADAR_AXES) {
            const stVals = rs
              .map((r) => stProfiles[`${ed}|${v.model}|${r.station_id}`]?.dims?.[ax.key])
              .filter((x) => x != null);
            if (stVals.length) {
              dims[ax.key] = Number(
                (stVals.reduce((a, b) => a + b, 0) / stVals.length).toFixed(1),
              );
            } else if (offProf?.dims?.[ax.key] != null) {
              dims[ax.key] = Number(offProf.dims[ax.key].toFixed(1));
            } else {
              dims[ax.key] = null;
            }
          }

          const totalReq = rs.reduce((a, r) => a + (r.requests || 0), 0);
          const totalTrunc = rs.reduce((a, r) => a + (r.truncations || 0), 0);
          const totalAnom = rs.reduce((a, r) => a + (r.anomalies || 0), 0);
          const totalFail = rs.reduce((a, r) => a + (r.failures || 0), 0);
          const issueRate = totalReq
            ? (totalTrunc + totalAnom + totalFail) / totalReq
            : 0;
          const avgTokList = rs
            .map((r) => (r.known_tokens != null && r.tested ? r.known_tokens / r.tested : null))
            .filter((x) => x != null);
          const avgTokens = avgTokList.length
            ? Math.round(avgTokList.reduce((a, b) => a + b, 0) / avgTokList.length)
            : null;
          const topStation = rs.length
            ? [...rs].sort((a, b) => b.grade - a.grade)[0]
            : null;
          const endedAt = rs.length
            ? Math.max(...rs.map((r) => r.ended_at))
            : offProf?.ended_at ?? offManual?.ended_at ?? 0;

          return {
            base: g.base,
            modelKey: v.model,
            effort: v.effort,
            grade: Number(grade.toFixed(2)),
            officialScore: officialScore != null ? Number(officialScore.toFixed(2)) : null,
            officialDims: offProf?.dims || null,
            dims,
            avgTokens,
            issueRate,
            truncRate: totalReq ? totalTrunc / totalReq : 0,
            anomRate: totalReq ? totalAnom / totalReq : 0,
            failRate: totalReq ? totalFail / totalReq : 0,
            totalReq,
            stationCount: rs.length,
            topStation,
            endedAt,
          };
        })
        .filter(Boolean);

      if (!tiers.length) return null;
      const best = tiers.reduce((b, cur) => (cur.grade > b.grade ? cur : b));
      return { base: g.base, best, tiers };
    })
    .filter(Boolean)
    .sort((a, b) => b.best.grade - a.best.grade);
}

// --- Alerts Popover ---
function renderAlerts(list) {
  const alerts = computeAlerts(list);
  const pill = $("#alert-pill");
  const txt = $("#alert-pill-text");
  const dot = pill.querySelector(".dot");
  if (alerts.length) {
    pill.classList.remove("calm");
    dot.className = "dot amber";
    txt.textContent = `${alerts.length} 站异常预警`;
  } else {
    pill.classList.add("calm");
    dot.className = "dot green";
    txt.textContent = "全站稳定";
  }

  const pop = $("#alert-popover");
  pop.innerHTML = `
    <h3>中转站波动与异常监测</h3>
    ${
      alerts.length
        ? alerts
            .slice(0, 6)
            .map(
              (a) => `<div class="pop-item">
                <div class="bar"><b>${esc(a.name)}</b><span class="push"></span><span class="pill-sm warn">${esc(a.reason)}</span></div>
                <small>最新得分 ${score(a.grade)} · 失败率 ${pct(a.failRate)} · <a href="#trend-section" data-jump-station="${a.station_id}" style="color:var(--accent)">查看走势 →</a></small>
              </div>`,
            )
            .join("")
        : `<p class="sub">当前批次所有已审核中转站异常率均低于 5%，未发现明显降智或高失败告警。</p>`
    }
  `;
}

$("#alert-pill").onclick = (e) => {
  e.stopPropagation();
  $("#alert-popover").classList.toggle("hidden");
};
document.addEventListener("click", (e) => {
  const pop = $("#alert-popover");
  if (!pop.classList.contains("hidden") && !pop.contains(e.target) && e.target !== $("#alert-pill")) {
    pop.classList.add("hidden");
  }
  const jump = e.target.closest("[data-jump-station]");
  if (jump) {
    station = Number(jump.dataset.jumpStation);
    pop.classList.add("hidden");
    render();
  }
});

// --- Hero & Dual Multi-Dimensional Radar (Relay Quality + EvalScope Intelligence) ---
const EVAL_RADAR_AXES = [
  { key: "gsm8k", label: "数学推理", tag: "MATH/AIME · 15%" },
  { key: "mmlu", label: "综合知识", tag: "SuperGPQA/Pro · 20%" },
  { key: "ceval", label: "中文高阶", tag: "C-Eval · 20%" },
  { key: "arc", label: "科学逻辑", tag: "SuperGPQA · 20%" },
  { key: "ifeval", label: "指令遵循", tag: "IFEval复合 · 25%" },
];

function polar(cx, cy, r, deg) {
  const rad = ((deg - 90) * Math.PI) / 180;
  return [cx + r * Math.cos(rad), cy + r * Math.sin(rad)];
}

function getOfficialProfileForScope(activeStation = null) {
  const offMap = data?.profiles?.official || {};
  const ed = edition.value;
  const scopedModel = model || activeStation?.best_model || "";
  if (scopedModel) {
    const exact = offMap[`${ed}|${scopedModel}`];
    if (exact) return exact;
    const manualList = (data?.official || []).filter(
      (o) => o.edition === ed && o.model === scopedModel,
    );
    if (manualList.length) {
      const last = manualList.at(-1);
      return {
        label: last.subscription_label,
        score: Number(Number(last.score).toFixed(2)),
        ended_at: last.ended_at,
        dims: null,
        counts: null,
        covered: 0,
        stability: null,
      };
    }
    return null;
  }
  // Overall scope: average available real official profiles across models in current edition (never fake 100!)
  const matched = models
    .map((m) => offMap[`${ed}|${m}`])
    .filter(Boolean);
  if (!matched.length) return null;
  const dims = {};
  const counts = {};
  let covered = 0;
  for (const ax of EVAL_RADAR_AXES) {
    const vals = matched.map((p) => p.dims?.[ax.key]).filter((v) => v != null);
    counts[ax.key] = matched.reduce((a, p) => a + (p.counts?.[ax.key] || 0), 0);
    if (vals.length) {
      dims[ax.key] = Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2));
      covered++;
    } else {
      dims[ax.key] = null;
    }
  }
  const stabList = matched.map((p) => p.stability).filter(Boolean);
  const avgField = (arr, k) =>
    Number((arr.reduce((a, x) => a + x[k], 0) / arr.length).toFixed(2));
  const stability = stabList.length
    ? {
        grade: avgField(stabList, "grade"),
        normal_rate: avgField(stabList, "normal_rate"),
        anti_truncation: avgField(stabList, "anti_truncation"),
        finish_norm: avgField(stabList, "finish_norm"),
        availability: avgField(stabList, "availability"),
      }
    : null;
  const avgScore = Number(
    (matched.reduce((a, p) => a + p.score, 0) / matched.length).toFixed(2),
  );
  return {
    label: `官方实测均值（${matched.length} 模型）`,
    score: avgScore,
    dims: covered ? dims : null,
    counts,
    covered,
    stability,
  };
}

function getStationIntelligenceForScope(activeStation) {
  if (!activeStation) return null;
  const stMap = data?.profiles?.stations || {};
  const ed = edition.value;
  const scopedModel = model || activeStation.best_model || "";
  if (scopedModel) {
    return stMap[`${ed}|${scopedModel}|${activeStation.station_id}`] || null;
  }
  const matched = models
    .map((m) => stMap[`${ed}|${m}|${activeStation.station_id}`])
    .filter(Boolean);
  if (!matched.length) return null;
  const dims = {};
  const counts = {};
  let covered = 0;
  let sumAll = 0;
  for (const ax of EVAL_RADAR_AXES) {
    const vals = matched.map((p) => p.dims?.[ax.key]).filter((v) => v != null);
    counts[ax.key] = matched.reduce((a, p) => a + (p.counts?.[ax.key] || 0), 0);
    if (vals.length) {
      dims[ax.key] = Number((vals.reduce((a, b) => a + b, 0) / vals.length).toFixed(2));
      covered++;
      sumAll += dims[ax.key];
    } else {
      dims[ax.key] = null;
    }
  }
  return {
    dims,
    counts,
    covered,
    overall: covered ? Number((sumAll / covered).toFixed(2)) : null,
  };
}

function strongestAxisSummary(axes, values) {
  let best = null;
  for (let i = 0; i < axes.length; i++) {
    const v = values[i];
    if (v != null && (best == null || v > best.val)) {
      best = { label: axes[i].label, val: v };
    }
  }
  return best ? `最强子轴：${best.label} (${best.val.toFixed(1)})` : "暂无分维实测";
}

function buildPentagonRadarSVG({
  axes,
  relayVals,
  officialVals,
  showRelay,
  showOfficial,
  ariaLabel,
}) {
  const cx = 210,
    cy = 152,
    R = 104;
  const n = axes.length;
  const angleOf = (i) => (360 / n) * i;
  const pt = (i, ratio) => polar(cx, cy, R * ratio, angleOf(i));

  const gridRings = [1, 0.75, 0.5, 0.25]
    .map((ratio, idx) => {
      const pts = axes
        .map((_, i) => pt(i, ratio).map((v) => v.toFixed(1)).join(","))
        .join(" ");
      return `<polygon points="${pts}" fill="${idx === 0 ? "rgba(148,163,184,0.035)" : "none"}" stroke="var(--chart-grid)" stroke-width="1" />`;
    })
    .join("");

  const spokes = axes
    .map((_, i) => {
      const [x2, y2] = pt(i, 1);
      return `<line x1="${cx}" y1="${cy}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="var(--chart-grid)" stroke-width="1" />`;
    })
    .join("");

  const scaleTicks = [
    [0, 0],
    [50, 0.5],
    [100, 1],
  ]
    .map(([val, ratio]) => {
      const [, y] = pt(0, ratio);
      return `<text x="${cx + 8}" y="${(y + 4).toFixed(1)}" fill="var(--text-3)" font-size="10">${val}</text>`;
    })
    .join("");

  const drawSeries = (vals, color, fillRgba, dashed) => {
    if (!vals || !vals.some((v) => v != null)) return "";
    const coords = vals.map((v, i) => {
      const clamped = v == null ? 0 : Math.max(0, Math.min(100, v));
      return { p: pt(i, clamped / 100), raw: v };
    });
    const polyPts = coords
      .map((c) => c.p.map((x) => x.toFixed(1)).join(","))
      .join(" ");
    const dots = coords
      .map(({ p: [x, y], raw }) =>
        raw == null
          ? ""
          : `<rect x="${(x - 3.7).toFixed(1)}" y="${(y - 3.7).toFixed(1)}" width="7.4" height="7.4" rx="3.7" ry="3.7" fill="var(--bg-card)" stroke="${color}" stroke-width="2.2" />`,
      )
      .join("");
    return `
      <g>
        <polygon points="${polyPts}" fill="${fillRgba}" stroke="${color}" stroke-width="2.2" stroke-linejoin="round" ${dashed ? 'stroke-dasharray="4 3"' : ""} />
        ${dots}
      </g>
    `;
  };

  const labelOffsets = [
    [0, -25, "middle"],
    [16, -4, "start"],
    [12, 20, "middle"],
    [-12, 20, "middle"],
    [-16, -4, "end"],
  ];

  const labels = axes
    .map((ax, i) => {
      const [vx, vy] = pt(i, 1);
      const [dx, dy, anchor] = labelOffsets[i] || [0, -14, "middle"];
      const lx = vx + dx;
      const ly = vy + dy;
      const bothMissing =
        (relayVals?.[i] == null || !showRelay) &&
        (officialVals?.[i] == null || !showOfficial);
      return `
        <text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${anchor}" fill="var(--text)" font-size="12.5" font-weight="600">${esc(ax.label)}</text>
        ${
          ax.tag || bothMissing
            ? `<text x="${lx.toFixed(1)}" y="${(ly + 13).toFixed(1)}" text-anchor="${anchor}" fill="var(--text-3)" font-size="10">${esc(bothMissing ? `${ax.tag ? ax.tag + " · " : ""}待测` : ax.tag)}</text>`
            : ""
        }
      `;
    })
    .join("");

  return `
    <svg class="radar-svg" viewBox="0 0 420 296" aria-label="${esc(ariaLabel)}">
      ${gridRings}
      ${spokes}
      ${scaleTicks}
      ${showRelay ? drawSeries(relayVals, "#5b7cfa", "rgba(91, 124, 250, 0.16)", false) : ""}
      ${showOfficial ? drawSeries(officialVals, "#d99026", "rgba(245, 165, 36, 0.10)", true) : ""}
      ${labels}
    </svg>
  `;
}

function buildRadarCardHTML({
  title,
  subtitle,
  axes,
  relayName,
  relayScore,
  relayVals,
  officialName,
  officialScore,
  officialVals,
  officialFallbackNote,
  expanded,
}) {
  const hasRelay = Boolean(relayVals && relayVals.some((v) => v != null));
  const hasOfficial = Boolean(officialVals && officialVals.some((v) => v != null));

  const body = expanded
    ? `<div class="radar-bars-dual">
        ${axes
          .map((ax, i) => {
            const rv = relayVals?.[i];
            const ov = officialVals?.[i];
            const diff = rv != null && ov != null ? rv - ov : null;
            return `<div class="radar-bar-item">
              <div class="radar-bar-head">
                <span><b>${esc(ax.label)}</b>${ax.tag ? ` <span class="sub">${esc(ax.tag)}</span>` : ""}</span>
                <span class="radar-bar-vals">
                  ${rv != null ? `<span style="color:#5b7cfa;font-weight:700">中转 ${rv.toFixed(1)}</span>` : `<span class="sub">中转 待测</span>`}
                  ${ov != null ? `<span style="color:#d99026;font-weight:700">官方 ${ov.toFixed(1)}</span>` : ""}
                  ${diff != null ? `<span class="${diff >= 0 ? "delta-pos" : "delta-neg"}">${diff >= 0 ? "+" : ""}${diff.toFixed(1)}</span>` : ""}
                </span>
              </div>
              <div class="radar-bar-stack">
                ${rv != null ? `<div class="dial-bar-track"><div class="dial-bar-fill" style="width:${Math.max(2, Math.min(100, rv))}%"></div></div>` : ""}
                ${ov != null ? `<div class="dial-bar-track"><div class="dial-bar-fill amber" style="width:${Math.max(2, Math.min(100, ov))}%"></div></div>` : ""}
              </div>
            </div>`;
          })
          .join("")}
      </div>`
    : `${buildPentagonRadarSVG({
        axes,
        relayVals,
        officialVals,
        showRelay: radarShowRelay && hasRelay,
        showOfficial: radarShowOfficial && hasOfficial,
        ariaLabel: title,
      })}
      <p class="radar-caption-foot">各子轴 0–100 真实得分 · 蓝实线为中转站，黄虚线为官方实测</p>`;

  const relayDelta =
    relayScore != null && officialScore != null ? relayScore - officialScore : null;

  return `
    <div class="radar-card">
      <div class="radar-card-head">
        <span class="radar-badge-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round">
            <polygon points="12,3 21,9.5 17.5,20 6.5,20 3,9.5" />
          </svg>
        </span>
        <div>
          <h3 class="radar-card-title">${esc(title)}</h3>
          <p class="radar-card-sub">${esc(subtitle)}</p>
        </div>
      </div>

      ${body}

      <div class="radar-legends">
        <button type="button" class="radar-legend-pill blue ${radarShowRelay && hasRelay ? "on" : "muted"}" data-radar-toggle="relay" ${hasRelay ? "" : "disabled"}>
          <span class="radar-legend-dot blue"></span>
          <div class="radar-legend-info">
            <div class="radar-legend-name">
              <span>${esc(relayName || "暂无中转站实测")}</span>
              ${relayScore != null ? `<span style="color:#5b7cfa">${relayScore.toFixed(1)} 分</span>` : ""}
              ${relayDelta != null ? `<span class="${relayDelta >= 0 ? "delta-pos" : "delta-neg"}" style="font-size:11.5px">较官方 ${relayDelta >= 0 ? "+" : ""}${relayDelta.toFixed(1)}</span>` : ""}
            </div>
            <div class="radar-legend-meta">${hasRelay ? esc(strongestAxisSummary(axes, relayVals)) : "该模型尚无中转站实测数据"}</div>
          </div>
          <span class="radar-check">✓</span>
        </button>

        <button type="button" class="radar-legend-pill amber ${radarShowOfficial && hasOfficial ? "on" : "muted"}" data-radar-toggle="official" ${hasOfficial ? "" : "disabled"}>
          <span class="radar-legend-dot amber"></span>
          <div class="radar-legend-info">
            <div class="radar-legend-name">
              <span>${esc(officialName || "官方实测基准")}</span>
              ${officialScore != null ? `<span style="color:#d99026">${officialScore.toFixed(1)} 分</span>` : ""}
            </div>
            <div class="radar-legend-meta">${hasOfficial ? esc(strongestAxisSummary(axes, officialVals)) : esc(officialFallbackNote || "暂无官方多维实测（管理员可通过「自测上报官方数据」补充）")}</div>
          </div>
          <span class="radar-check">✓</span>
        </button>
      </div>
    </div>
  `;
}

function renderHeroAndDial(list) {
  const alerts = computeAlerts(list);
  const totalRuns = all.length;
  const totalRequests = all.reduce((acc, r) => acc + (r.requests || 0), 0);
  const approvedCount = data.stations?.length || list.length;

  $("#hero-tickers").innerHTML = `
    <span class="ticker ${alerts.length ? "warn" : ""}">
      <span class="dot ${alerts.length ? "amber" : "green"}"></span>
      ${alerts.length ? `异常监测 · ${esc(alerts[0].name)} ${esc(alerts[0].reason)}` : "稳定性监测 · 当前批次无高异常告警"}
    </span>
    <span class="ticker accent">批次 ${esc(edition.value || "—")} · ${models.length} 个模型</span>
    <span class="ticker">EvalScope 五维智力评判 · 零密钥自测</span>
  `;

  $("#hero-stats").innerHTML = `
    <span><span class="dot green" style="margin-right:6px"></span><b>${approvedCount}</b> 家已审核中转站</span>
    <span><b>${models.length}</b> 个基准模型</span>
    <span><b>${totalRuns.toLocaleString()}</b> 次公开实测</span>
    <span><b>${totalRequests.toLocaleString()}</b> 次有效请求</span>
  `;

  $("#hero-station-strip").innerHTML =
    list
      .slice(0, 6)
      .map(
        (r) =>
          `<span class="station-badge"><span class="dot ${r.issue_rate < 0.05 ? "green" : "amber"}"></span>${esc(r.name)}</span>`,
      )
      .join("") + (list.length > 6 ? `<span>+${list.length - 6} 站</span>` : "");

  // Latest strip
  const newest = all.slice(-3).reverse();
  $("#latest-strip").innerHTML = newest.length
    ? `<span class="latest-label">最新实测</span>` +
      newest
        .map(
          (r) =>
            `<span class="latest-item">${esc(r.name)} · ${esc(r.model)} <b>${score(r.grade)}</b> <span style="color:var(--text-3)">${date(r.ended_at).slice(5, 16)}</span></span>`,
        )
        .join("")
    : `<span class="latest-label">暂无公开实测记录，可通过管理后台导入或通过前端自测提交审核</span>`;

  // Top-5 Selector + Dual Multi-Dimensional Radar (Relay Quality + EvalScope Intelligence)
  const top5 = list.slice(0, 5);
  if (dialIndex >= top5.length) dialIndex = 0;
  const active = top5[dialIndex] || null;
  const offProfile = getOfficialProfileForScope(active);
  const stIntel = getStationIntelligenceForScope(active);
  const activeScopeModel = model || active?.best_model || baseModel || "";
  const scopeLabel = activeScopeModel || "综合排行（多模型均值）";

  $("#dial-caption").textContent = `${scopeLabel} · 双多维能力对比`;
  $("#radar-scope-note").textContent = offProfile
    ? `当前对比官方：${offProfile.label}（实测 ${offProfile.score.toFixed(1)} 分，非 100 分假设）`
    : "当前模型暂无官方实测基准，管理员可点击「管理 → 自测上报官方数据」补充";
  $("#dial-toggle").textContent = dialExpanded ? "合起来（雷达图）" : "拆开看（分轴条）";

  if (!active && !offProfile) {
    $("#dial-stage").innerHTML = `<div class="card"><p class="empty">当前批次及模型暂无实测数据</p></div>`;
    $("#dial-selector").innerHTML = "";
    return;
  }

  // Chart 1: Relay Quality & Stability 5-axis radar
  const relayAxes = [
    { key: "grade", label: model ? "模型得分" : "综合得分", tag: "Score" },
    { key: "ok", label: "正常完成率", tag: "Normal" },
    { key: "trunc", label: "防截断表现", tag: "No-Trunc" },
    { key: "anom", label: "结束规范率", tag: "Valid-End" },
    { key: "avail", label: "请求可用率", tag: "Avail" },
  ];
  const relayQualityVals = active ? stationDims(active).map((d) => d.val) : null;
  const offStab = offProfile?.stability || null;
  const offQualityVals = offStab
    ? [
        offStab.grade,
        offStab.normal_rate,
        offStab.anti_truncation,
        offStab.finish_norm,
        offStab.availability,
      ]
    : null;

  // Chart 2: Model Intelligence 5-axis radar (EvalScope dimensions)
  const relayIntelVals = stIntel
    ? EVAL_RADAR_AXES.map((ax) => stIntel.dims?.[ax.key] ?? null)
    : null;
  const offIntelVals = offProfile?.dims
    ? EVAL_RADAR_AXES.map((ax) => offProfile.dims?.[ax.key] ?? null)
    : null;

  const relayTitle = active
    ? `${active.name}${activeScopeModel ? ` · ${activeScopeModel}` : ""}`
    : "暂无中转站实测";
  const offTitle = offProfile
    ? `${offProfile.label}${activeScopeModel ? ` · ${activeScopeModel}` : ""}`
    : "官方实测基准";

  $("#dial-stage").innerHTML =
    buildRadarCardHTML({
      title: "中转站评测维度 · 服务质量与稳定性",
      subtitle: "衡量中转站传输可靠性、防截断与请求可用率（蓝色中转站 vs 黄色官方实测）",
      axes: relayAxes,
      relayName: relayTitle,
      relayScore: active?.grade ?? null,
      relayVals: relayQualityVals,
      officialName: offTitle,
      officialScore: offStab ? offStab.grade : offProfile?.score ?? null,
      officialVals: offQualityVals,
      officialFallbackNote: offProfile
        ? `已有官方综合分 ${offProfile.score.toFixed(1)}，暂缺分项稳定性明细（可用管理员自测补充）`
        : "暂无官方实测数据（绝不假设官方为 100 分）",
      expanded: dialExpanded,
    }) +
    buildRadarCardHTML({
      title: "模型智能度维度 · EvalScope 五维智力",
      subtitle: "借鉴 EvalScope 五大基准独立评分，对比中转站与官方真实智力轮廓",
      axes: EVAL_RADAR_AXES,
      relayName: relayTitle,
      relayScore: stIntel?.overall ?? null,
      relayVals: relayIntelVals,
      officialName: offTitle,
      officialScore: offProfile?.overall ?? offProfile?.score ?? null,
      officialVals: offIntelVals,
      officialFallbackNote: offProfile
        ? `已有官方综合分 ${offProfile.score.toFixed(1)}，暂缺 EvalScope 五维明细`
        : "暂无官方 EvalScope 实测数据（绝不假设官方为 100 分）",
      expanded: dialExpanded,
    });

  $("#dial-stage").onclick = (e) => {
    const pill = e.target.closest("[data-radar-toggle]");
    if (!pill || pill.disabled) return;
    if (pill.dataset.radarToggle === "relay") radarShowRelay = !radarShowRelay;
    else if (pill.dataset.radarToggle === "official") radarShowOfficial = !radarShowOfficial;
    renderHeroAndDial(rankedList);
  };

  $("#dial-selector").innerHTML = top5.length
    ? top5
        .map(
          (r, i) => `
          <button type="button" class="dial-tab ${i === dialIndex ? "active" : ""}" data-dial-i="${i}">
            <span class="idx">0${i + 1}</span>
            <span class="nm">${esc(r.name)}</span>
            <span class="sc">${r.grade.toFixed(1)}</span>
          </button>`,
        )
        .join("")
    : "";
}

$("#dial-toggle").onclick = () => {
  dialExpanded = !dialExpanded;
  renderHeroAndDial(rankedList);
};
$("#dial-selector").onclick = (e) => {
  const btn = e.target.closest("[data-dial-i]");
  if (!btn) return;
  dialIndex = Number(btn.dataset.dialI);
  const chosen = rankedList[dialIndex];
  if (chosen) {
    station = chosen.station_id;
    renderHeroAndDial(rankedList);
    chart();
  }
};

// --- Shared ModelDial-Style Drawer & Multi-Tier Helpers ---
function renderTierDimCardsHTML(activeEffort, dimsObj, officialDimsObj) {
  return `
    <div class="tier-dims-head">能力维度明细 · ${esc(activeEffort === "default" ? "default (默认)" : activeEffort)}</div>
    <div class="tier-dims-grid">
      ${EVAL_RADAR_AXES.map((ax) => {
        const val = dimsObj?.[ax.key];
        const offVal = officialDimsObj?.[ax.key];
        const diff = val != null && offVal != null ? val - offVal : null;
        return `<div class="tier-dim-card">
          <div class="tier-dim-label">
            <span>${esc(ax.label)}</span>
            <span class="sub">${esc(ax.tag)}</span>
          </div>
          <div class="tier-dim-val">${val != null ? `${val.toFixed(1)}<small>/ 100</small>` : `<span class="sub" style="font-size:14px">待测</span>`}</div>
          <div class="dial-bar-track" style="margin-top:6px"><div class="dial-bar-fill" style="width:${val != null ? Math.max(2, Math.min(100, val)) : 0}%"></div></div>
          <div class="tier-dim-foot">
            ${
              offVal != null
                ? `官方 ${offVal.toFixed(1)}${diff != null ? ` · <span class="${diff >= 0 ? "delta-pos" : "delta-neg"}">${diff >= 0 ? "+" : ""}${diff.toFixed(1)}</span>` : ""}`
                : "暂无同档官方分维对照"
            }
          </div>
        </div>`;
      }).join("")}
    </div>
  `;
}

function renderStationTierDrawerHTML(r, expandKey) {
  const ed = edition.value;
  const stProfiles = data?.profiles?.stations || {};
  const offProfiles = data?.profiles?.official || {};
  const groupsToRender =
    r.tier_runs && r.tier_runs.length > 1
      ? [{ base: baseModel, runs: r.tier_runs }]
      : r.multi_tier_groups || [];
  if (!groupsToRender.length) return "";

  const blocks = groupsToRender
    .map((grp) => {
      const grpKey = `${expandKey}|${grp.base}`;
      const bestRun = grp.runs.reduce((b, c) => ((c.grade ?? -1) > (b.grade ?? -1) ? c : b));
      const activeModelKey = activeDrawerTierByKey.get(grpKey) || bestRun.model;
      const activeRun = grp.runs.find((x) => x.model === activeModelKey) || bestRun;
      const activeEffort = parseModelEffort(activeRun.model).effort || "default";

      const rowsData = grp.runs.map((run) => {
        const eff = parseModelEffort(run.model).effort || "default";
        const prof = stProfiles[`${ed}|${run.model}|${r.station_id}`] || null;
        const offP = offProfiles[`${ed}|${run.model}`] || null;
        const offMan = (data.official || [])
          .filter((o) => o.edition === ed && o.model === run.model)
          .at(-1);
        const offScore = offP?.score ?? offMan?.score ?? null;
        const req = Math.max(1, run.requests || 1);
        const issue =
          ((run.truncations || 0) + (run.anomalies || 0) + (run.failures || 0)) / req;
        const avgTok =
          run.known_tokens != null && run.tested ? Math.round(run.known_tokens / run.tested) : null;
        return {
          run,
          effort: eff,
          grade: run.grade,
          offScore,
          diff: offScore != null ? run.grade - offScore : null,
          dims: prof?.dims || {},
          offDims: offP?.dims || null,
          avgTok,
          issue,
        };
      });

      const maxGrade = Math.max(...rowsData.map((x) => x.grade ?? -1));
      const axisBest = {};
      for (const ax of EVAL_RADAR_AXES) {
        const vs = rowsData.map((x) => x.dims[ax.key]).filter((v) => v != null);
        axisBest[ax.key] = vs.length ? Math.max(...vs) : null;
      }
      const activeRow = rowsData.find((x) => x.run.model === activeRun.model) || rowsData[0];

      return `
        <div class="tier-drawer-head">
          <div>
            <h3 class="tier-drawer-title">${esc(r.name)} · ${esc(grp.base)} · 思考档位</h3>
            <p class="tier-drawer-sub">${esc(activeEffort)} · 综合分 ${score(activeRun.grade)}${activeRow.diff != null ? `（较官方 ${delta(activeRow.diff)}）` : ""} · 已测 ${rowsData.length} 档</p>
          </div>
          <div class="tier-drawer-actions">
            <button type="button" class="chip-btn" data-jump-tier-model="${esc(activeRun.model)}" data-jump-tier-station="${r.station_id}">定位该档走势 →</button>
            <button type="button" class="chip-btn" data-collapse-station="${esc(expandKey)}">收起</button>
          </div>
        </div>
        <div class="tier-table-shell">
          <table class="tier-table-grid">
            <thead>
              <tr>
                <th>实测档位</th>
                <th>综合分</th>
                <th>较官方</th>
                ${EVAL_RADAR_AXES.map((ax) => `<th>${esc(ax.label)}</th>`).join("")}
                <th>均题 Token</th>
                <th>异常率</th>
                <th>切至该档</th>
              </tr>
            </thead>
            <tbody>
              ${rowsData
                .map((row) => {
                  const isShown = row.run.model === bestRun.model;
                  const isActive = row.run.model === activeRun.model;
                  return `<tr class="tier-child-row ${isActive ? "is-active" : ""}" data-select-drawer-tier="${esc(grpKey)}" data-tier-model="${esc(row.run.model)}">
                    <td>
                      <span class="tier-name-cell">
                        <span class="tier-name-label">${esc(row.effort)}</span>
                        ${isShown ? `<span class="tier-shown-badge">榜单展示</span>` : ""}
                      </span>
                    </td>
                    <td><span class="tier-score-main ${row.grade === maxGrade ? "tier-best" : ""}">${score(row.grade)}</span></td>
                    <td class="${row.diff == null ? "" : row.diff >= 0 ? "delta-pos" : "delta-neg"}">${row.diff != null ? delta(row.diff) : "—"}</td>
                    ${EVAL_RADAR_AXES.map((ax) => {
                      const v = row.dims[ax.key];
                      const best = v != null && axisBest[ax.key] != null && v === axisBest[ax.key];
                      return `<td class="${best ? "tier-best" : ""}">${v != null ? v.toFixed(1) : "—"}</td>`;
                    }).join("")}
                    <td>${row.avgTok != null ? row.avgTok.toLocaleString() : "—"}</td>
                    <td class="${row.issue >= 0.08 ? "rate-bad" : row.issue >= 0.03 ? "rate-warn" : ""}">${pct(row.issue)}</td>
                    <td><button type="button" class="chip-btn" style="padding:3px 9px;font-size:11.5px" data-pin-tier="${esc(row.run.model)}" data-pin-base="${esc(grp.base)}">单独查看</button></td>
                  </tr>`;
                })
                .join("")}
            </tbody>
          </table>
        </div>
        ${renderTierDimCardsHTML(activeEffort, activeRow.dims, activeRow.offDims)}
        <div class="tier-overview-strip">
          <span>运行概览（<b>${esc(activeEffort)}</b>）：</span>
          <span>样本 <b>${activeRun.tested}</b> 题</span>
          <span>已知 Token <b>${activeRun.known_tokens != null ? activeRun.known_tokens.toLocaleString() : "—"}</b></span>
          <span>截断 <b>${activeRun.truncations}</b> / 异常 <b>${activeRun.anomalies}</b> / 失败 <b>${activeRun.failures}</b></span>
          <span>测试结束 <b>${date(activeRun.ended_at).slice(5, 16)}</b></span>
        </div>
      `;
    })
    .join('<hr style="border:0;border-top:1px solid var(--border);margin:16px 0">');

  return `<tr class="tier-drawer-row"><td colspan="11"><div class="tier-drawer-card">${blocks}</div></td></tr>`;
}

// --- Main Leaderboard (Station View) ---
function renderLeaderboard(list) {
  if ($("#board-subtitle")) {
    $("#board-subtitle").textContent =
      baseModel && !model
        ? `当前按 ${baseModel} 各站最高分档位排名 · 点击「档位 ⌄」展开查看该站全部思考等级表现`
        : "按本期最新完整实测排名 · 点击站点切换趋势，点击「+」加入多站对比";
  }

  const q = boardSearch.trim().toLowerCase();
  const filtered = list.filter((r) => {
    if (boardFilter === "complete" && !r.complete) return false;
    if (boardFilter === "healthy" && r.issue_rate >= 0.05) return false;
    if (
      q &&
      !r.name.toLowerCase().includes(q) &&
      !(r.canonical_base_url || "").toLowerCase().includes(q)
    )
      return false;
    return true;
  });

  const bestGrade = filtered.length
    ? Math.max(...filtered.filter((r) => r.complete).map((r) => r.grade))
    : null;

  const totalPages = Math.max(1, Math.ceil(filtered.length / boardPageSize));
  if (boardPage > totalPages) boardPage = totalPages;
  const pageRows = filtered.slice(
    (boardPage - 1) * boardPageSize,
    boardPage * boardPageSize,
  );

  const ref = data.official
    .filter((r) => r.edition === edition.value && model && model === r.model)
    .at(-1);
  const isMergedBaseMode = Boolean(baseModel && !model);

  $("#board").innerHTML = `<table>
    <thead>
      <tr>
        <th>排名</th>
        <th>中转站</th>
        <th>${model || isMergedBaseMode ? "得分" : "综合得分"}</th>
        <th>${model ? "对照差值" : isMergedBaseMode ? "档位覆盖" : "模型覆盖"}</th>
        ${head}
        <th>对比</th>
      </tr>
    </thead>
    <tbody>
      ${
        ref
          ? `<tr class="official-row">
              <td>对照</td>
              <td>${esc(ref.subscription_label)}<small>官方订阅实测基准 · 差值按各站测试时点计算</small></td>
              <td><span class="score-big" style="color:var(--amber)">${score(ref.score)}</span></td>
              <td colspan="6">官方基准不参与排名</td>
              <td>${date(ref.ended_at).slice(5, 16)}</td>
              <td>—</td>
            </tr>`
          : ""
      }
      ${
        pageRows.length
          ? pageRows
              .map((r) => {
                const rank = r.complete
                  ? list.findIndex((x) => x.grade === r.grade) + 1
                  : null;
                const o = model ? reference(r.ended_at) : null;
                const diff = model && o ? r.grade - o.score : null;
                const dims = stationDims(r);
                const isBest = r.complete && bestGrade != null && r.grade === bestGrade;
                const inCmp = compareIds.includes(r.station_id);
                const expandKey = `${r.station_id}|${baseModel || "_all"}`;
                const hasMultiTiers =
                  (r.tier_runs && r.tier_runs.length > 1) ||
                  (r.multi_tier_groups && r.multi_tier_groups.length > 0);
                const isExpanded = hasMultiTiers && expandedStationKeys.has(expandKey);
                const totalTierCount = r.tier_runs
                  ? r.tier_runs.length
                  : (r.multi_tier_groups || []).reduce((a, g) => a + g.runs.length, 0);
                const pillLabel = r.tier_runs
                  ? `${r.best_effort} · ${r.tier_runs.length} 档`
                  : `多档明细 · ${totalTierCount} 档`;

                return `<tr data-id="${r.station_id}" class="${station === r.station_id ? "selected" : ""} ${inCmp ? "compared" : ""} ${isExpanded ? "is-expanded" : ""}">
                  <td><span class="rank-num ${rank && rank <= 3 ? "top" : ""}">${rank ? String(rank).padStart(2, "0") : "—"}</span></td>
                  <td>
                    <div class="station-cell">
                      <span class="st-avatar">${esc(r.name.slice(0, 1))}</span>
                      <div>
                        <button class="station-name-btn">${esc(r.name)}</button>
                        <small>${r.canonical_base_url ? esc(r.canonical_base_url) : "无公开链接"}</small>
                        ${
                          hasMultiTiers
                            ? `<div><span class="tier-expand-pill ${isExpanded ? "open" : ""}" role="button" tabindex="0" data-expand-station="${esc(expandKey)}" aria-expanded="${isExpanded}">${esc(pillLabel)} <span class="tier-chev">${isExpanded ? "⌃" : "⌄"}</span></span></div>`
                            : ""
                        }
                      </div>
                    </div>
                  </td>
                  <td>
                    <div class="score-cell">
                      <span class="score-big ${isBest ? "best-val" : ""}">${r.complete ? score(r.grade) : "待补测"}${isBest ? '<i class="best-dot"></i>' : ""}</span>
                      ${
                        r.complete
                          ? `<div class="seg-mini" title="得分 / 完成 / 防截断 / 规范 / 可用">${dims.map((d) => `<span><i style="width:${Math.max(4, Math.min(100, d.val))}%"></i></span>`).join("")}</div>`
                          : ""
                      }
                    </div>
                  </td>
                  <td class="${diff == null ? "" : diff >= 0 ? "delta-pos" : "delta-neg"}">${model ? (diff != null ? delta(diff) : "—") : isMergedBaseMode ? `${r.coverage} 档` : `${r.coverage} / ${models.length}`}</td>
                  ${metrics(r)}
                  <td><span class="cmp-toggle ${inCmp ? "active" : ""}" role="button" tabindex="0" data-cmp="${r.station_id}" title="加入/移出多站对比">${inCmp ? "✓" : "+"}</span></td>
                </tr>${isExpanded ? renderStationTierDrawerHTML(r, expandKey) : ""}`;
              })
              .join("")
          : `<tr><td colspan="11" class="empty">没有符合筛选条件的中转站</td></tr>`
      }
    </tbody>
  </table>`;

  renderPager($("#board-pager"), {
    page: boardPage,
    totalPages,
    total: filtered.length,
    pageSize: boardPageSize,
    pageSizes: [5, 10, 20, 50],
    unit: "站",
    onPage: (p) => {
      boardPage = p;
      renderLeaderboard(rankedList);
    },
    onSize: (sz) => {
      boardPageSize = sz;
      boardPage = 1;
      renderLeaderboard(rankedList);
    },
  });

  $("#board").onclick = (e) => {
    const expBtn = e.target.closest("[data-expand-station]");
    if (expBtn) {
      e.stopPropagation();
      const k = expBtn.dataset.expandStation;
      if (expandedStationKeys.has(k)) expandedStationKeys.delete(k);
      else expandedStationKeys.add(k);
      renderLeaderboard(rankedList);
      return;
    }
    const collapseBtn = e.target.closest("[data-collapse-station]");
    if (collapseBtn) {
      e.stopPropagation();
      expandedStationKeys.delete(collapseBtn.dataset.collapseStation);
      renderLeaderboard(rankedList);
      return;
    }
    const pinBtn = e.target.closest("[data-pin-tier]");
    if (pinBtn) {
      e.stopPropagation();
      baseModel = pinBtn.dataset.pinBase;
      model = pinBtn.dataset.pinTier;
      focus = model;
      dialIndex = 0;
      render();
      return;
    }
    const jumpBtn = e.target.closest("[data-jump-tier-model]");
    if (jumpBtn) {
      e.stopPropagation();
      station = Number(jumpBtn.dataset.jumpTierStation);
      focus = jumpBtn.dataset.jumpTierModel;
      chart();
      $("#chart").scrollIntoView({ behavior: "smooth", block: "nearest" });
      return;
    }
    const drawerRow = e.target.closest("[data-select-drawer-tier]");
    if (drawerRow) {
      e.stopPropagation();
      activeDrawerTierByKey.set(
        drawerRow.dataset.selectDrawerTier,
        drawerRow.dataset.tierModel,
      );
      renderLeaderboard(rankedList);
      return;
    }
    const cmp = e.target.closest("[data-cmp]");
    if (cmp) {
      e.stopPropagation();
      toggleCompare(Number(cmp.dataset.cmp));
      return;
    }
    const tr = e.target.closest("tr[data-id]");
    if (tr) {
      station = +tr.dataset.id;
      const idx = rankedList.findIndex((r) => r.station_id === station);
      if (idx >= 0 && idx < 5) dialIndex = idx;
      render();
      $("#chart").scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  };
}

// --- ModelDial-Style Model Intelligence & Effort-Tier Leaderboard View ---
function renderModelTierDrawerHTML(grp) {
  const grpKey = `model|${grp.base}`;
  const activeKey = activeDrawerTierByKey.get(grpKey) || grp.best.modelKey;
  const activeTier = grp.tiers.find((t) => t.modelKey === activeKey) || grp.best;

  const maxGrade = Math.max(...grp.tiers.map((t) => t.grade));
  const axisBest = {};
  for (const ax of EVAL_RADAR_AXES) {
    const vals = grp.tiers.map((t) => t.dims[ax.key]).filter((v) => v != null);
    axisBest[ax.key] = vals.length ? Math.max(...vals) : null;
  }

  return `<tr class="tier-drawer-row"><td colspan="11">
    <div class="tier-drawer-card">
      <div class="tier-drawer-head">
        <div>
          <h3 class="tier-drawer-title">${esc(grp.base)} · 思考档位</h3>
          <p class="tier-drawer-sub">${esc(activeTier.effort)} · 综合分 ${score(activeTier.grade)}${activeTier.officialScore != null ? ` · 官方基准 ${score(activeTier.officialScore)}` : ""} · 覆盖 ${activeTier.stationCount} 家中转站</p>
        </div>
        <div class="tier-drawer-actions">
          <button type="button" class="chip-btn" data-model-to-stations="${esc(grp.base)}" data-model-tier="${esc(activeTier.modelKey)}">查看中转站排名 →</button>
          <button type="button" class="chip-btn" data-collapse-model="${esc(grp.base)}">收起</button>
        </div>
      </div>

      <div class="tier-table-shell">
        <table class="tier-table-grid">
          <thead>
            <tr>
              <th>实测档位</th>
              <th>综合分</th>
              <th>官方基准</th>
              ${EVAL_RADAR_AXES.map((ax) => `<th>${esc(ax.label)}</th>`).join("")}
              <th>均题 Token</th>
              <th>异常率</th>
              <th>对比</th>
            </tr>
          </thead>
          <tbody>
            ${grp.tiers
              .map((t) => {
                const isShown = t.modelKey === grp.best.modelKey;
                const isActive = t.modelKey === activeTier.modelKey;
                const inCmp = compareTierKeys.includes(t.modelKey);
                return `<tr class="tier-child-row ${isActive ? "is-active" : ""}" data-select-model-tier="${esc(grpKey)}" data-tier-key="${esc(t.modelKey)}">
                  <td>
                    <span class="tier-name-cell">
                      <span class="tier-name-label">${esc(t.effort)}</span>
                      ${isShown ? `<span class="tier-shown-badge">榜单展示</span>` : ""}
                    </span>
                  </td>
                  <td><span class="tier-score-main ${t.grade === maxGrade ? "tier-best" : ""}">${score(t.grade)}</span></td>
                  <td>${t.officialScore != null ? `<span style="color:var(--amber);font-weight:600">${score(t.officialScore)}</span>` : "—"}</td>
                  ${EVAL_RADAR_AXES.map((ax) => {
                    const v = t.dims[ax.key];
                    const best = v != null && axisBest[ax.key] != null && v === axisBest[ax.key];
                    return `<td class="${best ? "tier-best" : ""}">${v != null ? v.toFixed(1) : "—"}</td>`;
                  }).join("")}
                  <td>${t.avgTokens != null ? t.avgTokens.toLocaleString() : "—"}</td>
                  <td class="${t.issueRate >= 0.08 ? "rate-bad" : t.issueRate >= 0.03 ? "rate-warn" : ""}">${pct(t.issueRate)}</td>
                  <td><span class="cmp-toggle ${inCmp ? "active" : ""}" role="button" tabindex="0" data-cmp-tier="${esc(t.modelKey)}" title="加入/移出同模型或跨模型档位对比">${inCmp ? "✓" : "+"}</span></td>
                </tr>`;
              })
              .join("")}
          </tbody>
        </table>
      </div>

      ${renderTierDimCardsHTML(activeTier.effort, activeTier.dims, activeTier.officialDims)}

      <div class="tier-overview-strip">
        <span>运行概览（<b>${esc(activeTier.effort)}</b>）：</span>
        <span>实测站点 <b>${activeTier.stationCount}</b> 家</span>
        <span>总请求 <b>${activeTier.totalReq.toLocaleString()}</b> 次</span>
        <span>截断 <b>${pct(activeTier.truncRate)}</b> · 异常 <b>${pct(activeTier.anomRate)}</b> · 失败 <b>${pct(activeTier.failRate)}</b></span>
        ${activeTier.topStation ? `<span>最优站点 <b>${esc(activeTier.topStation.name)} (${score(activeTier.topStation.grade)})</b></span>` : ""}
      </div>
    </div>
  </td></tr>`;
}

function renderModelLeaderboard(list) {
  if ($("#board-subtitle")) {
    $("#board-subtitle").textContent =
      "各模型默认以本项最高分智能档位参与排名 · 点击模型名或「档位 ⌄」展开同一模型的全部思考等级，点击「+」支持同模型多档或跨模型对比";
  }

  const q = boardSearch.trim().toLowerCase();
  const filtered = list.filter((g) => {
    if (!q) return true;
    return (
      g.base.toLowerCase().includes(q) ||
      g.tiers.some((t) => t.effort.toLowerCase().includes(q))
    );
  });

  const bestOverall = filtered.length
    ? Math.max(...filtered.map((g) => g.best.grade))
    : null;
  const subAxisLeader = {};
  for (const ax of EVAL_RADAR_AXES) {
    const vals = filtered.map((g) => g.best.dims[ax.key]).filter((v) => v != null);
    subAxisLeader[ax.key] = vals.length ? Math.max(...vals) : null;
  }

  $("#board").innerHTML = `<table>
    <thead>
      <tr>
        <th>排名</th>
        <th>模型 / 思考档位</th>
        <th>综合分</th>
        ${EVAL_RADAR_AXES.map((ax) => `<th>${esc(ax.label)}</th>`).join("")}
        <th>均题 Token</th>
        <th>异常率</th>
        <th>对比</th>
      </tr>
    </thead>
    <tbody>
      ${
        filtered.length
          ? filtered
              .map((g, idx) => {
                const best = g.best;
                const isExp = expandedModelGroups.has(g.base);
                const inCmp = compareTierKeys.includes(best.modelKey);
                const multiCount = g.tiers.length;
                const pillText =
                  multiCount > 1 ? `${best.effort} · ${multiCount} 档` : best.effort;

                return `<tr class="model-parent-row ${isExp ? "is-expanded" : ""} ${inCmp ? "compared" : ""}" data-model-base="${esc(g.base)}">
                  <td><span class="rank-num ${idx < 3 ? "top" : ""}">${String(idx + 1).padStart(2, "0")}</span></td>
                  <td>
                    <div class="station-cell">
                      <span class="st-avatar">${esc(g.base.slice(0, 1))}</span>
                      <div>
                        <button type="button" class="station-name-btn" data-expand-model="${esc(g.base)}" aria-expanded="${isExp}">${esc(g.base)}</button>
                        <div>
                          <span class="tier-expand-pill ${isExp ? "open" : ""}" role="button" tabindex="0" data-expand-model="${esc(g.base)}" aria-expanded="${isExp}">${esc(pillText)} <span class="tier-chev">${isExp ? "⌃" : "⌄"}</span></span>
                        </div>
                      </div>
                    </div>
                  </td>
                  <td>
                    <span class="score-big ${bestOverall != null && best.grade === bestOverall ? "best-val" : ""}">${score(best.grade)}${bestOverall != null && best.grade === bestOverall ? '<i class="best-dot"></i>' : ""}</span>
                  </td>
                  ${EVAL_RADAR_AXES.map((ax) => {
                    const v = best.dims[ax.key];
                    const isLead = v != null && subAxisLeader[ax.key] != null && v === subAxisLeader[ax.key];
                    return `<td>
                      <div class="axis-mini-cell">
                        <span class="axis-mini-val ${isLead ? "tier-best" : ""}">${v != null ? v.toFixed(1) : "—"}${isLead ? '<i class="best-dot"></i>' : ""}</span>
                        ${v != null ? `<span class="axis-mini-bar"><i style="width:${Math.max(4, Math.min(100, v))}%"></i></span>` : ""}
                      </div>
                    </td>`;
                  }).join("")}
                  <td>${best.avgTokens != null ? best.avgTokens.toLocaleString() : "—"}</td>
                  <td class="${best.issueRate >= 0.08 ? "rate-bad" : best.issueRate >= 0.03 ? "rate-warn" : ""}">${pct(best.issueRate)}</td>
                  <td><span class="cmp-toggle ${inCmp ? "active" : ""}" role="button" tabindex="0" data-cmp-tier="${esc(best.modelKey)}" title="加入/移出档位对比">${inCmp ? "✓" : "+"}</span></td>
                </tr>${isExp ? renderModelTierDrawerHTML(g) : ""}`;
              })
              .join("")
          : `<tr><td colspan="11" class="empty">当前批次暂无模型评测数据</td></tr>`
      }
    </tbody>
  </table>`;
  $("#board-pager").innerHTML = "";

  $("#board").onclick = (e) => {
    const cmpTier = e.target.closest("[data-cmp-tier]");
    if (cmpTier) {
      e.stopPropagation();
      toggleCompareTier(cmpTier.dataset.cmpTier);
      return;
    }
    const exp = e.target.closest("[data-expand-model]");
    if (exp) {
      e.stopPropagation();
      const b = exp.dataset.expandModel;
      if (expandedModelGroups.has(b)) expandedModelGroups.delete(b);
      else expandedModelGroups.add(b);
      syncUrlTierParams();
      renderModelLeaderboard(modelBoardList);
      return;
    }
    const collapse = e.target.closest("[data-collapse-model]");
    if (collapse) {
      e.stopPropagation();
      expandedModelGroups.delete(collapse.dataset.collapseModel);
      syncUrlTierParams();
      renderModelLeaderboard(modelBoardList);
      return;
    }
    const toSt = e.target.closest("[data-model-to-stations]");
    if (toSt) {
      e.stopPropagation();
      boardView = "stations";
      baseModel = toSt.dataset.modelToStations;
      model = toSt.dataset.modelTier;
      focus = model;
      render();
      return;
    }
    const tierRow = e.target.closest("[data-select-model-tier]");
    if (tierRow) {
      e.stopPropagation();
      activeDrawerTierByKey.set(
        tierRow.dataset.selectModelTier,
        tierRow.dataset.tierKey,
      );
      renderModelLeaderboard(modelBoardList);
    }
  };
}

$("#board-view-mode").onclick = (e) => {
  const btn = e.target.closest("[data-bview]");
  if (!btn) return;
  boardView = btn.dataset.bview;
  boardPage = 1;
  render();
};

$("#explain-toggle").onclick = () => {
  const box = $("#explain-panel");
  box.classList.toggle("hidden");
  $("#explain-toggle").textContent = box.classList.contains("hidden")
    ? "评分说明 ⌄"
    : "收起说明 ⌃";
};
$("#board-filter").onclick = (e) => {
  const btn = e.target.closest("[data-filter]");
  if (!btn) return;
  boardFilter = btn.dataset.filter;
  boardPage = 1;
  for (const b of $$("#board-filter button"))
    b.classList.toggle("active", b === btn);
  renderLeaderboard(rankedList);
};
$("#board-search").oninput = (e) => {
  boardSearch = e.target.value;
  boardPage = 1;
  if (boardView === "models") renderModelLeaderboard(modelBoardList);
  else renderLeaderboard(rankedList);
};

// --- Multi-Station & Multi-Tier Comparison Dock & Modals ---
function toggleCompare(id) {
  if (compareIds.includes(id)) {
    compareIds = compareIds.filter((x) => x !== id);
  } else {
    if (compareIds.length >= 4) compareIds.shift();
    compareIds.push(id);
  }
  renderLeaderboard(rankedList);
  renderScatter(rankedList);
  renderCompareDock();
}

function toggleCompareTier(tierKey) {
  if (compareTierKeys.includes(tierKey)) {
    compareTierKeys = compareTierKeys.filter((x) => x !== tierKey);
  } else {
    if (compareTierKeys.length >= 4) compareTierKeys.shift();
    compareTierKeys.push(tierKey);
  }
  syncUrlTierParams();
  if (boardView === "models") renderModelLeaderboard(modelBoardList);
  renderCompareDock();
}

function findTierEntry(tierKey) {
  for (const g of modelBoardList) {
    const found = g.tiers.find((t) => t.modelKey === tierKey);
    if (found) return found;
  }
  return null;
}

function renderCompareDock() {
  const dock = $("#compare-dock");
  if (boardView === "models" && compareTierKeys.length) {
    const validTiers = compareTierKeys.map(findTierEntry).filter(Boolean);
    if (!validTiers.length) {
      dock.classList.add("hidden");
      return;
    }
    dock.classList.remove("hidden");
    dock.innerHTML =
      validTiers
        .map(
          (t) =>
            `<span class="dock-chip">${esc(t.base)} · ${esc(t.effort)}<button type="button" data-rm-tier="${esc(t.modelKey)}" aria-label="移除">×</button></span>`,
        )
        .join("") +
      `<span class="sub" style="margin:0 4px">${validTiers.length} / 4</span>
       <button type="button" class="chip-btn" id="dock-clear-tiers">清空</button>
       <button type="button" class="cta-sm" id="dock-open-tiers">对比档位 →</button>`;

    dock.onclick = (e) => {
      const rm = e.target.closest("[data-rm-tier]");
      if (rm) return toggleCompareTier(rm.dataset.rmTier);
      if (e.target.id === "dock-clear-tiers") {
        compareTierKeys = [];
        syncUrlTierParams();
        renderModelLeaderboard(modelBoardList);
        renderCompareDock();
      }
      if (e.target.id === "dock-open-tiers") openTierCompareModal();
    };
    return;
  }

  const valid = compareIds
    .map((id) => rankedList.find((r) => r.station_id === id))
    .filter(Boolean);
  if (!valid.length) {
    dock.classList.add("hidden");
    return;
  }
  dock.classList.remove("hidden");
  dock.innerHTML =
    valid
      .map(
        (r) =>
          `<span class="dock-chip">${esc(r.name)}<button type="button" data-rm-cmp="${r.station_id}" aria-label="移除">×</button></span>`,
      )
      .join("") +
    `<span class="sub" style="margin:0 4px">${valid.length} / 4</span>
     <button type="button" class="chip-btn" id="dock-clear">清空</button>
     <button type="button" class="cta-sm" id="dock-open">对比成绩 →</button>`;

  dock.onclick = (e) => {
    const rm = e.target.closest("[data-rm-cmp]");
    if (rm) return toggleCompare(Number(rm.dataset.rmCmp));
    if (e.target.id === "dock-clear") {
      compareIds = [];
      renderLeaderboard(rankedList);
      renderScatter(rankedList);
      renderCompareDock();
    }
    if (e.target.id === "dock-open") openCompareModal();
  };
}

function buildMultiTierRadarSVG(entries) {
  const cx = 210,
    cy = 152,
    R = 104;
  const axes = EVAL_RADAR_AXES;
  const pt = (i, ratio) => polar(cx, cy, R * ratio, (360 / axes.length) * i);
  const rings = [1, 0.75, 0.5, 0.25]
    .map(
      (ratio, idx) =>
        `<polygon points="${axes.map((_, i) => pt(i, ratio).map((v) => v.toFixed(1)).join(",")).join(" ")}" fill="${idx === 0 ? "rgba(148,163,184,0.035)" : "none"}" stroke="var(--chart-grid)" stroke-width="1" />`,
    )
    .join("");
  const spokes = axes
    .map((_, i) => {
      const [x2, y2] = pt(i, 1);
      return `<line x1="${cx}" y1="${cy}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="var(--chart-grid)" stroke-width="1" />`;
    })
    .join("");
  const polys = entries
    .map((t, idx) => {
      const col = CMP_COLORS[idx % CMP_COLORS.length];
      const vals = axes.map((ax) => t.dims[ax.key]);
      if (!vals.some((v) => v != null)) return "";
      const pts = vals
        .map((v, i) => pt(i, Math.max(0, Math.min(100, v ?? 0)) / 100).map((n) => n.toFixed(1)).join(","))
        .join(" ");
      return `<polygon points="${pts}" fill="${col}22" stroke="${col}" stroke-width="2.2" stroke-linejoin="round" />`;
    })
    .join("");
  const offsets = [
    [0, -18, "middle"],
    [14, 0, "start"],
    [10, 18, "middle"],
    [-10, 18, "middle"],
    [-14, 0, "end"],
  ];
  const labels = axes
    .map((ax, i) => {
      const [vx, vy] = pt(i, 1);
      const [dx, dy, anchor] = offsets[i];
      return `<text x="${(vx + dx).toFixed(1)}" y="${(vy + dy).toFixed(1)}" text-anchor="${anchor}" fill="var(--text)" font-size="12" font-weight="600">${esc(ax.label)}</text>`;
    })
    .join("");
  return `<svg class="radar-svg" viewBox="0 0 420 296" aria-label="多档位五维智能度叠加雷达图">${rings}${spokes}${polys}${labels}</svg>`;
}

function openTierCompareModal() {
  let chosen = compareTierKeys.map(findTierEntry).filter(Boolean);
  if (chosen.length < 2) {
    const firstMulti = modelBoardList.find((g) => g.tiers.length >= 2);
    chosen = firstMulti
      ? firstMulti.tiers.slice(0, 4)
      : modelBoardList.map((g) => g.best).slice(0, 3);
  }
  if (!chosen.length) {
    show(`<h2>模型与档位横向对比</h2><p class="empty">当前批次暂无可对比的模型档位数据。</p>`);
    return;
  }

  const maxTok = Math.max(1, ...chosen.map((t) => t.avgTokens || 0));
  const blocks = [
    {
      title: "综合智能得分",
      rows: chosen.map((t) => ({
        name: `${t.base} · ${t.effort}`,
        val: t.grade,
        max: 100,
        text: score(t.grade),
      })),
    },
    ...EVAL_RADAR_AXES.map((ax) => ({
      title: `${ax.label} (${ax.tag})`,
      rows: chosen.map((t) => ({
        name: `${t.base} · ${t.effort}`,
        val: t.dims[ax.key] ?? 0,
        max: 100,
        text: t.dims[ax.key] != null ? t.dims[ax.key].toFixed(1) : "—",
      })),
    })),
    {
      title: "均题 Token 消耗（思考深度）",
      rows: chosen.map((t) => ({
        name: `${t.base} · ${t.effort}`,
        val: t.avgTokens || 0,
        max: maxTok,
        text: t.avgTokens != null ? t.avgTokens.toLocaleString() : "—",
      })),
    },
  ];

  show(`
    <h2>模型与智能档位对比 · ${esc(edition.value)}</h2>
    <p class="sub">支持对比同一模型的不同思考档位（如 low vs high vs xhigh）以及跨模型档位表现。</p>
    <div style="display:flex;gap:8px;flex-wrap:wrap;margin:10px 0">
      ${chosen
        .map(
          (t, i) =>
            `<span class="pill-sm info" style="border-color:${CMP_COLORS[i % CMP_COLORS.length]};color:${CMP_COLORS[i % CMP_COLORS.length]}">● ${esc(t.base)} · ${esc(t.effort)} (${score(t.grade)})</span>`,
        )
        .join("")}
    </div>
    ${buildMultiTierRadarSVG(chosen)}
    <div class="cmp-bars">
      ${blocks
        .map(
          (blk) => `<div class="cmp-metric-block">
            <b>${esc(blk.title)}</b>
            ${blk.rows
              .map(
                (row, i) => `<div class="cmp-row">
                  <span>${esc(row.name)}</span>
                  <div class="cmp-track"><div class="cmp-fill" style="width:${Math.max(2, Math.min(100, (row.val / row.max) * 100))}%;background:${CMP_COLORS[i % CMP_COLORS.length]}"></div></div>
                  <b style="text-align:right">${esc(row.text)}</b>
                </div>`,
              )
              .join("")}
          </div>`,
        )
        .join("")}
    </div>
  `);
}

function openCompareModal() {
  let chosen = compareIds
    .map((id) => rankedList.find((r) => r.station_id === id))
    .filter(Boolean);
  if (chosen.length < 2) chosen = rankedList.slice(0, Math.min(3, rankedList.length));
  if (!chosen.length) {
    show(`<h2>多站横向对比</h2><p class="empty">当前批次暂无可对比的中转站数据。</p>`);
    return;
  }

  // Gather per-model latest scores for chosen stations
  const latestByPair = new Map();
  for (const r of all) latestByPair.set(`${r.station_id}|${r.model}`, r);

  const metricBlocks = [
    {
      title: model ? `${model} 得分` : "综合得分",
      rows: chosen.map((r) => ({ name: r.name, val: r.grade ?? 0, max: 100, text: score(r.grade ?? 0) })),
    },
    ...models.map((m) => ({
      title: `单模型 · ${m}`,
      rows: chosen.map((r) => {
        const rec = latestByPair.get(`${r.station_id}|${m}`);
        return {
          name: r.name,
          val: rec?.grade ?? 0,
          max: 100,
          text: rec ? score(rec.grade) : "未测",
        };
      }),
    })),
    {
      title: "正常完成率（越高越稳定）",
      rows: chosen.map((r) => {
        const v = (1 - r.issue_rate) * 100;
        return { name: r.name, val: v, max: 100, text: v.toFixed(1) + "%" };
      }),
    },
    {
      title: "均题 Token 消耗（越低越省）",
      rows: (() => {
        const vals = chosen.map((r) =>
          r.known_tokens != null && r.tested ? Math.round(r.known_tokens / r.tested) : 0,
        );
        const mx = Math.max(1, ...vals);
        return chosen.map((r, i) => ({
          name: r.name,
          val: vals[i],
          max: mx,
          text: vals[i] ? vals[i].toLocaleString() : "—",
        }));
      })(),
    },
  ];

  show(`
    <h2>多站横向对比 · ${esc(edition.value)}</h2>
    <p class="sub">对比各中转站在同一批次下的能力得分、单模型表现、稳定性与 Token 消耗（可在排行榜勾选「+」自定义对比集合）。</p>
    <div class="cmp-bars">
      ${metricBlocks
        .map(
          (blk) => `<div class="cmp-metric-block">
            <b>${esc(blk.title)}</b>
            ${blk.rows
              .map(
                (row, i) => `<div class="cmp-row">
                  <span>${esc(row.name)}</span>
                  <div class="cmp-track"><div class="cmp-fill" style="width:${Math.max(2, Math.min(100, (row.val / row.max) * 100))}%;background:${CMP_COLORS[i % CMP_COLORS.length]}"></div></div>
                  <b style="text-align:right">${esc(row.text)}</b>
                </div>`,
              )
              .join("")}
          </div>`,
        )
        .join("")}
    </div>
  `);
}

$("#open-compare-nav").onclick = () =>
  boardView === "models" ? openTierCompareModal() : openCompareModal();
$("#open-compare-table").onclick = () =>
  boardView === "models" ? openTierCompareModal() : openCompareModal();

// --- Historical Trend Chart (#chart, preserving <circle> contract for smoke.js) ---
function refs() {
  return data.official.filter(
    (x) => x.edition === edition.value && x.model === focus,
  );
}
function reference(t) {
  return refs()
    .filter((x) => x.ended_at <= t)
    .at(-1);
}

function chart() {
  const box = $("#chart"),
    history = all.filter((r) => r.station_id === station),
    rsAll = history.filter((r) => r.model === focus),
    osAll = refs();
  const cutoff30d = Math.floor(Date.now() / 1000) - 30 * 86400;
  const trimLocal = rsAll.length > 20;
  const rs = trimLocal ? rsAll.filter((r) => r.ended_at >= cutoff30d) : rsAll;
  const os = trimLocal ? osAll.filter((r) => r.ended_at >= cutoff30d) : osAll;
  const trimmedLocalCount = rsAll.length - rs.length;
  const hiddenTotal30d = (data?.hidden_older_runs || 0) + trimmedLocalCount;
  const last = rs.at(-1),
    o = last && reference(last.ended_at);

  box.innerHTML = history.length
    ? `<div class="bar">
        <h2 style="margin:0;font-size:18px">${esc(history[0].name)} · 历史走势</h2>
        <select id="focus" aria-label="趋势模型" ${model ? "disabled" : ""}>${models.map((m) => `<option ${focus === m ? "selected" : ""}>${esc(m)}</option>`).join("")}</select>
        ${hiddenTotal30d > 0 ? `<span class="pill-sm info">仅展示近 30 天（已省略更早 ${hiddenTotal30d} 条）</span>` : ""}
        <div class="push"></div>
        <span class="blue">● 中转站实测</span>
        ${os.length ? '<span class="orange">● 官方订阅基准</span>' : '<span class="sub">暂无官方对照</span>'}
        <button id="detail">测试明细 ↗</button>
      </div>`
    : `<p class="empty">暂无评测记录 · 请在管理中导入套件及测试数据</p>`;

  if (!history.length) return;
  $("#focus").onchange = (e) => {
    focus = e.target.value;
    chart();
  };
  $("#detail").onclick = () => detail(rs, os);
  if (!last) {
    box.insertAdjacentHTML("beforeend", `<p class="empty">此模型尚未测试</p>`);
    return;
  }

  const points = [...rs, ...os],
    ts = points.map((r) => r.ended_at),
    lo = Math.min(...ts),
    hi = Math.max(...ts),
    floor = Math.max(
      0,
      Math.floor(
        (Math.min(...points.map((r) => r.grade ?? r.score)) - 3) / 10,
      ) * 10,
    ),
    x = (t) => (lo === hi ? 530 : 48 + (974 * (t - lo)) / (hi - lo)),
    y = (v) => 18 + (164 * (100 - v)) / Math.max(10, 100 - floor);

  const areaPoints = rs.length > 1
    ? `${x(rs[0].ended_at)},182 ${rs.map((r) => `${x(r.ended_at)},${y(r.grade)}`).join(" ")} ${x(rs.at(-1).ended_at)},182`
    : "";

  function line(arr, color, official) {
    const coords = arr.map((r) => [x(r.ended_at), y(r.grade ?? r.score)]);
    return (
      `<polyline points="${coords.join(" ")}" fill="none" stroke="${color}" stroke-width="2.6" ${official ? 'stroke-dasharray="6 5"' : ""}/>` +
      coords
        .map(
          ([a, b], i) =>
            `<circle tabindex="0" data-i="${points.indexOf(arr[i])}" cx="${a}" cy="${b}" r="5.2" fill="${color}" stroke="var(--bg-card)" stroke-width="2"/>`,
        )
        .join("")
    );
  }

  const diffPrev = rs.length > 1 ? last.grade - rs.at(-2).grade : null;
  const diffRef = o ? last.grade - o.score : null;
  const issueRate =
    ((last.truncations || 0) + (last.anomalies || 0) + (last.failures || 0)) /
    Math.max(1, last.requests || 1);

  box.insertAdjacentHTML(
    "beforeend",
    `<div class="chart-kpis">
      <strong>${score(last.grade)}</strong>
      <span class="${diffPrev == null ? "sub" : diffPrev >= 0 ? "delta-pos" : "delta-neg"}">${diffPrev != null ? "较上次 " + delta(diffPrev) : "首次实测"}</span>
      ${diffRef != null ? `<span class="${diffRef >= 0 ? "delta-pos" : "delta-neg"}">较当时官方 ${delta(diffRef)}</span>` : ""}
      <span class="sub">本次异常率 ${pct(issueRate)} · ${last.requests} 次请求</span>
    </div>
    <div id="plot">
      <svg viewBox="0 0 1070 218" aria-label="按测试结束时间绘制的得分走势">
        <defs>
          <linearGradient id="rbArea" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0%" stop-color="var(--accent)" stop-opacity="0.22" />
            <stop offset="100%" stop-color="var(--accent)" stop-opacity="0" />
          </linearGradient>
        </defs>
        ${Array.from({ length: 5 }, (_, i) => {
          const v = 100 - (i * (100 - floor)) / 4;
          return `<path d="M48 ${y(v)} H1022" stroke="var(--chart-grid)"/><text x="6" y="${y(v) + 4}">${v}</text>`;
        }).join("")}
        ${(lo === hi ? [lo] : Array.from({ length: 6 }, (_, i) => lo + ((hi - lo) * i) / 5))
          .map(
            (t) =>
              `<text x="${x(t)}" y="206" text-anchor="middle">${date(t).slice(5, hi - lo < 432000 ? 16 : 10)}</text>`,
          )
          .join("")}
        ${areaPoints ? `<polygon points="${areaPoints}" fill="url(#rbArea)" />` : ""}
        ${line(os, "#f5a524", true)}
        ${line(rs, "#7492ff", false)}
      </svg>
    </div>
    <p id="tip"></p>`,
  );

  function tip(r) {
    const ref = reference(r.ended_at);
    $("#tip").textContent =
      `${date(r.ended_at)} · ${r.subscription_label || r.name} · ${score(r.grade ?? r.score)} 分` +
      (r.task_id
        ? ` · ${r.tested} 个样本 · ${r.requests} 次请求` +
          (ref
            ? ` · 对照 ${date(ref.ended_at)}（${delta(r.grade - ref.score)}）`
            : " · 当时无官方对照")
        : "");
  }
  tip(last);
  for (const c of box.querySelectorAll("circle"))
    c.onmouseenter = c.onfocus = c.onclick = () => tip(points[c.dataset.i]);
}

// --- Performance vs Token Consumption Scatter Plot (Pareto Frontier) ---
function renderScatter(list) {
  const pts = list
    .filter((r) => r.complete && r.known_tokens != null && r.tested > 0)
    .map((r) => ({
      ...r,
      avgTok: r.known_tokens / r.tested,
    }));

  const side = $("#scatter-side");
  const main = $("#scatter-main");

  if (!pts.length) {
    side.innerHTML = `<p class="empty">暂无可用 Token 数据</p>`;
    main.innerHTML = `<p class="empty">需要包含已知 Token 用量的完整实测记录以绘制效率散点图</p>`;
    return;
  }

  // Compute Pareto frontier: lower avgTok & higher grade dominates
  const sortedByTok = pts.slice().sort((a, b) => a.avgTok - b.avgTok || b.grade - a.grade);
  const pareto = [];
  let maxG = -Infinity;
  for (const p of sortedByTok) {
    if (p.grade > maxG) {
      pareto.push(p);
      maxG = p.grade;
    }
  }
  const paretoIds = new Set(pareto.map((p) => p.station_id));

  const selected =
    pts.find((p) => p.station_id === scatterFocusId) || pareto.at(-1) || pts[0];
  scatterFocusId = selected.station_id;
  const isPareto = paretoIds.has(selected.station_id);
  const inCmp = compareIds.includes(selected.station_id);

  side.innerHTML = `
    <div>
      <div class="bar" style="gap:8px">
        <span class="st-avatar">${esc(selected.name.slice(0, 1))}</span>
        <div><b>${esc(selected.name)}</b><small>${selected.canonical_base_url ? esc(selected.canonical_base_url) : "无公开链接"}</small></div>
      </div>
      <div class="st-kpi-grid" style="margin:14px 0 10px">
        <div class="st-kpi"><div class="k">${model ? "模型得分" : "综合得分"}</div><div class="v">${score(selected.grade)}</div></div>
        <div class="st-kpi"><div class="k">均题 Token</div><div class="v">${Math.round(selected.avgTok).toLocaleString()}</div></div>
      </div>
      ${
        isPareto
          ? `<div class="pareto-badge">✦ 位于效率前沿 · 同消耗下得分更高</div>`
          : `<p class="sub">当前异常率 ${pct(selected.issue_rate)} · 覆盖 ${selected.usage_count}/${selected.requests} 请求</p>`
      }
      <div class="bar" style="margin-top:12px">
        <button type="button" class="chip-btn" id="sc-cmp-btn">${inCmp ? "✓ 已加入对比" : "+ 加入对比"}</button>
        <button type="button" class="chip-btn" id="sc-trend-btn">查看走势 →</button>
      </div>
    </div>
    <div style="margin-top:auto;border-top:1px solid var(--border);padding-top:12px">
      <div class="sub" style="margin-bottom:8px">效率前沿上的 ${pareto.length} 个中转站</div>
      <div class="pareto-chips">
        ${pareto
          .map(
            (p) =>
              `<button type="button" class="chip-btn ${p.station_id === selected.station_id ? "dark" : ""}" data-sc-id="${p.station_id}">${esc(p.name)}</button>`,
          )
          .join("")}
      </div>
    </div>
  `;

  $("#sc-cmp-btn").onclick = () => toggleCompare(selected.station_id);
  $("#sc-trend-btn").onclick = () => {
    station = selected.station_id;
    render();
    $("#chart").scrollIntoView({ behavior: "smooth", block: "nearest" });
  };
  for (const b of side.querySelectorAll("[data-sc-id]")) {
    b.onclick = () => {
      scatterFocusId = Number(b.dataset.scId);
      renderScatter(rankedList);
    };
  }

  // SVG Scatter Plot (uses <rect rx="6"> markers instead of <circle> to preserve smoke.js selector count)
  const W = 760,
    H = 310,
    padL = 46,
    padR = 26,
    padT = 22,
    padB = 38;
  const minTok = Math.min(...pts.map((p) => p.avgTok));
  const maxTok = Math.max(...pts.map((p) => p.avgTok));
  const tokLo = Math.max(0, minTok * 0.92);
  const tokHi = maxTok === minTok ? minTok + 100 : maxTok * 1.06;
  const gLo = Math.max(0, Math.floor((Math.min(...pts.map((p) => p.grade)) - 4) / 5) * 5);
  const gHi = Math.min(100, Math.ceil((Math.max(...pts.map((p) => p.grade)) + 3) / 5) * 5);

  const sx = (v) => padL + ((W - padL - padR) * (v - tokLo)) / Math.max(1, tokHi - tokLo);
  const sy = (v) => padT + ((H - padT - padB) * (gHi - v)) / Math.max(5, gHi - gLo);

  const yTicks = Array.from({ length: 5 }, (_, i) => gHi - ((gHi - gLo) * i) / 4);
  const xTicks = Array.from({ length: 5 }, (_, i) => tokLo + ((tokHi - tokLo) * i) / 4);
  const frontierPts = pareto.map((p) => `${sx(p.avgTok).toFixed(1)},${sy(p.grade).toFixed(1)}`).join(" ");

  main.innerHTML = `
    <div class="bar" style="margin-bottom:6px;font-size:12px;color:var(--text-3)">
      <span>得分 ↑</span>
      <span style="color:var(--accent)">↖ 高分 · 低消耗更优</span>
      <span class="push"></span>
      <span>均题已知 Token →</span>
    </div>
    <svg class="scatter-svg" viewBox="0 0 ${W} ${H}" aria-label="得分与 Token 消耗效率散点图">
      ${yTicks
        .map(
          (v) =>
            `<path d="M${padL} ${sy(v).toFixed(1)} H${W - padR}" stroke="var(--chart-grid)" /><text x="6" y="${(sy(v) + 4).toFixed(1)}">${v.toFixed(0)}</text>`,
        )
        .join("")}
      ${xTicks
        .map(
          (v) =>
            `<text x="${sx(v).toFixed(1)}" y="${H - 12}" text-anchor="middle">${Math.round(v).toLocaleString()}</text>`,
        )
        .join("")}
      ${
        showPareto && pareto.length > 1
          ? `<polyline points="${frontierPts}" fill="none" stroke="var(--accent)" stroke-width="2.2" stroke-dasharray="5 4" opacity="0.85" />`
          : ""
      }
      ${(() => {
        const placed = [];
        return pts
          .map((p) => {
            const cx = sx(p.avgTok);
            const cy = sy(p.grade);
            const sel = p.station_id === selected.station_id;
            const par = paretoIds.has(p.station_id);
            const sz = sel ? 14 : par ? 11 : 9;
            const fill = par ? "var(--accent)" : "var(--text-3)";
            const leftSide = cx > W - 140;
            let ly = cy + 4;
            for (const prev of placed) {
              if (Math.abs(prev.x - cx) < 95 && Math.abs(prev.y - ly) < 16) {
                ly = prev.y < cy ? cy + 18 : cy - 12;
              }
            }
            placed.push({ x: cx, y: ly });
            return `
              <g class="sc-point" data-sc-pt="${p.station_id}" style="cursor:pointer">
                <rect x="${(cx - sz / 2).toFixed(1)}" y="${(cy - sz / 2).toFixed(1)}" width="${sz}" height="${sz}" rx="${sz / 2}" ry="${sz / 2}" fill="${fill}" stroke="${sel ? "var(--text)" : "var(--bg-card)"}" stroke-width="${sel ? 2.5 : 1.5}" />
                <text x="${(cx + (leftSide ? -10 : 10)).toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="${leftSide ? "end" : "start"}" fill="${sel || par ? "var(--text)" : "var(--text-3)"}" font-weight="${sel ? 700 : 500}">${esc(p.name)}</text>
              </g>`;
          })
          .join("");
      })()}
    </svg>
  `;

  main.onclick = (e) => {
    const g = e.target.closest("[data-sc-pt]");
    if (!g) return;
    scatterFocusId = Number(g.dataset.scPt);
    renderScatter(rankedList);
  };
}

$("#pareto-toggle").onclick = (e) => {
  showPareto = !showPareto;
  e.currentTarget.setAttribute("aria-pressed", String(showPareto));
  e.currentTarget.classList.toggle("dark", showPareto);
  renderScatter(rankedList);
};

// --- Detail Modal (with instant pagination over historical runs) ---
async function detail(rs, os, initialPage = 1, initialPageSize = 10) {
  const ids = await call(
    "samples?" + new URLSearchParams({ edition: edition.value, model: focus }),
  );
  const ordered = rs.slice().reverse();
  let curPage = initialPage;
  let pageSize = initialPageSize;

  const renderPage = () => {
    const totalPages = Math.max(1, Math.ceil(ordered.length / pageSize));
    curPage = Math.max(1, Math.min(totalPages, curPage));
    const pageItems = ordered.slice((curPage - 1) * pageSize, curPage * pageSize);
    show(
      `<h2>${esc(focus)} · ${esc(edition.value)}</h2>
      <details><summary>样本清单 · ${ids.length}</summary><div class="mono" style="margin-top:6px;max-height:90px;overflow:auto">${esc(ids.map((r) => r.sample_id).join(", "))}</div></details>
      <p class="sub">差值采用测试结束时已有的最近官方实测，不向前回填。各比率含重试。</p>
      <div class="scroll"><table><tr><th>任务</th><th>得分</th><th>对照差值</th>${head}</tr>${pageItems
        .map(
          (r) =>
            `<tr><td>${esc(r.task_id)}<small>${date(r.started_at)} 开始</small></td><td>${score(r.grade)}</td><td>${reference(r.ended_at) ? delta(r.grade - reference(r.ended_at).score) : "—"}</td>${metrics(r)}</tr>`,
        )
        .join("")}</table></div>
      <div id="detail-pager" class="pager"></div>
      ${os.map((r) => `<p class="sub">${esc(r.subscription_label)} · ${date(r.ended_at)} · ${score(r.score)} 分</p>`).join("")}`,
    );
    renderPager($("#detail-pager"), {
      page: curPage,
      totalPages,
      total: ordered.length,
      pageSize,
      pageSizes: [5, 10, 20, 50],
      unit: "次",
      onPage: (nextP) => {
        curPage = nextP;
        renderPage();
      },
      onSize: (nextSz) => {
        pageSize = nextSz;
        curPage = 1;
        renderPage();
      },
    });
  };
  renderPage();
}

// =========================================================================
// User Account Auth (Required for Frontend Self-Test; 3/day + IP rate limit)
// =========================================================================
function openAuthModal(mode = "login", onSuccess = null, notice = "") {
  if (currentUser && mode === "account") {
    show(`
      <h2>${currentUser.is_admin ? "管理员会话" : "账号与自测配额"}</h2>
      <div class="st-kpi-grid">
        <div class="st-kpi"><div class="k">身份</div><div class="v" style="font-size:16px">${esc(currentUser.username)}</div></div>
        <div class="st-kpi"><div class="k">${currentUser.is_admin ? "权限边界" : "绑定邮箱"}</div><div class="v mono" style="font-size:13px">${esc(currentUser.is_admin ? "ADMIN_TOKEN（与普通用户隔离）" : currentUser.email)}</div></div>
        <div class="st-kpi"><div class="k">今日提交限额</div><div class="v">${currentUser.is_admin ? "无限制" : `${currentUser.daily_remaining} / ${currentUser.daily_limit}`}</div></div>
      </div>
      <p class="sub">${currentUser.is_admin ? "管理员模式不受账号每日提交限额与 IP 限流约束；管理令牌已缓存在本机浏览器，刷新页面无需重复输入，点击「退出管理模式」即可清除。" : `为防止恶意刷提交，每个账号每天最多提交 ${currentUser.daily_limit} 份自测报告，同时启用 IP 级别每日与频次限制。`}</p>
      <div class="bar" style="margin-top:14px">
        <button type="button" class="dark" id="auth-go-selftest">前往前端自测 →</button>
        <button type="button" class="chip-btn" id="auth-logout-btn">${currentUser.is_admin ? "退出管理模式" : "退出登录"}</button>
      </div>
    `);
    $("#auth-go-selftest").onclick = () => openSelfTest(station);
    $("#auth-logout-btn").onclick = async () => {
      if (currentUser.is_admin) {
        setAdminToken("");
        await load();
        closeModal();
        return;
      }
      await call("auth/logout", {}).catch(() => {});
      setUserSession("", null);
      closeModal();
    };
    return;
  }

  let tab = mode === "register" ? "register" : "login";
  const renderForm = () => {
    show(`
      <h2>${tab === "login" ? "登录账号" : "注册新账号"}</h2>
      ${notice ? `<div class="st-security-banner">${esc(notice)}</div>` : ""}
      <div class="auth-tabs">
        <button type="button" data-auth-tab="login" class="${tab === "login" ? "active" : ""}">登录</button>
        <button type="button" data-auth-tab="register" class="${tab === "register" ? "active" : ""}">邮箱注册</button>
      </div>
      ${
        tab === "login"
          ? `<form id="auth-login-form">
              <label><span>邮箱 *</span><input name="email" type="email" required placeholder="you@example.com" /></label>
              <label><span>密码 *</span><input name="password" type="password" required autocomplete="current-password" placeholder="请输入密码" /></label>
              <div class="bar">
                <button type="submit" class="dark">登录</button>
                ${data?.demo ? `<button type="button" class="chip-btn" id="fill-demo-user">一键填入演示账号</button>` : ""}
              </div>
              ${data?.demo ? `<small>本地演示账号：<code>demo@relaybench.local</code> / <code>demo123456</code></small>` : ""}
            </form>`
          : `<form id="auth-register-form">
              <label><span>用户名（2–32 字）*</span><input name="username" required minlength="2" maxlength="32" placeholder="例如：测试员A" /></label>
              <label><span>邮箱 *</span><input name="email" type="email" required placeholder="you@example.com" /></label>
              <div class="bar">
                <button type="button" class="chip-btn" id="reg-send-code">发送 6 位邮箱验证码</button>
                <span class="sub">验证码 10 分钟内有效</span>
              </div>
              <label><span>6 位邮箱验证码 *</span><input name="code" required placeholder="请输入验证码" /></label>
              <label><span>密码（至少 8 位）*</span><input name="password" type="password" required minlength="8" maxlength="128" autocomplete="new-password" placeholder="至少 8 位字符" /></label>
              <small>注册后每个账号每天最多提交 3 份前端自测，同时启用 IP 级防刷限制。</small>
              <button type="submit" class="dark">注册并登录</button>
            </form>`
      }
    `);

    for (const b of article.querySelectorAll("[data-auth-tab]")) {
      b.onclick = () => {
        tab = b.dataset.authTab;
        renderForm();
      };
    }

    if (tab === "login") {
      const f = $("#auth-login-form");
      const fillBtn = $("#fill-demo-user");
      if (fillBtn) {
        fillBtn.onclick = () => {
          f.elements.email.value = "demo@relaybench.local";
          f.elements.password.value = "demo123456";
        };
      }
      f.onsubmit = async (e) => {
        e.preventDefault();
        const res = await call("auth/login", Object.fromEntries(new FormData(f)));
        setUserSession(res.token, res.user);
        if (onSuccess) onSuccess();
        else closeModal();
      };
    } else {
      const f = $("#auth-register-form");
      $("#reg-send-code").onclick = async () => {
        await call("code", { email: f.elements.email.value });
        msg.textContent = data?.demo ? "验证码已打印在本地终端" : "验证码已发送至邮箱";
      };
      f.onsubmit = async (e) => {
        e.preventDefault();
        const res = await call("auth/register", Object.fromEntries(new FormData(f)));
        setUserSession(res.token, res.user);
        if (onSuccess) onSuccess();
        else closeModal();
      };
    }
  };
  renderForm();
}

$("#auth-btn").onclick = () =>
  openAuthModal(currentUser ? "account" : "login");

// =========================================================================
// Frontend Self-Test (Browser-Direct Execution, Strict Zero Key Retention)
// =========================================================================
function isLocalOrIpHost(hostname) {
  const h = String(hostname || "").toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (h === "localhost" || h.endsWith(".localhost") || h === "::1" || h === "0.0.0.0") {
    return true;
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return true;
  if (h.includes(":")) return true; // IPv6 literal
  return false;
}

function isInsecureHttpDomain(raw) {
  try {
    const u = new URL(String(raw || "").trim());
    return u.protocol === "http:" && !isLocalOrIpHost(u.hostname);
  } catch {
    return false;
  }
}

function normalizeBaseUrl(raw) {
  const s = String(raw || "").trim().replace(/\/+$/, "");
  const u = new URL(s);
  if (u.protocol !== "https:" && u.protocol !== "http:")
    throw Error("请输入规范的 HTTP 或 HTTPS 基础地址");
  if (u.username || u.password) throw Error("地址不得包含认证信息");
  return u.href.replace(/\/+$/, "");
}

function buildSelfTestEndpoint(baseUrl, protocol) {
  const b = baseUrl.replace(/\/+$/, "");
  if (protocol === "anthropic") return `${b}/messages`;
  if (protocol === "responses") return `${b}/responses`;
  return `${b}/chat/completions`;
}

function classifyClientError(err, status) {
  if (err?.name === "AbortError") return "aborted";
  if (status === 429) return "rate_limit";
  if (status >= 400) return "http";
  const m = String(err?.message || "").toLowerCase();
  if (/timeout|timed out/.test(m)) return "timeout";
  if (/failed to fetch|cors|networkerror|load failed/.test(m)) return "cors";
  return "network";
}

function buildProtocolBody({ protocol, modelName, messages, maxTokens, stream, bodyPatch }) {
  const patch = bodyPatch && typeof bodyPatch === "object" ? bodyPatch : {};
  if (protocol === "anthropic") {
    return { model: modelName, max_tokens: maxTokens, stream, ...patch, messages };
  }
  if (protocol === "responses") {
    return {
      model: modelName,
      max_output_tokens: maxTokens,
      stream,
      ...patch,
      input: messages.length === 1 ? messages[0].content : messages,
    };
  }
  const hasEffortPatch = Object.keys(patch).length > 0;
  const family = detectModelFamily(modelName);
  const omitTemp =
    hasEffortPatch &&
    ["openai_legacy_o", "openai_modern", "claude_adaptive", "claude_legacy"].includes(family);
  return {
    model: modelName,
    max_tokens: maxTokens,
    ...(omitTemp ? {} : { temperature: 0 }),
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
    ...patch,
    messages,
  };
}

function extractNonStreamReply(json, protocol) {
  if (protocol === "anthropic") {
    return (json.content || []).map((c) => c.text || "").join("");
  }
  if (protocol === "responses") {
    return (
      json.output_text ||
      (json.output || [])
        .flatMap((o) => o.content || [])
        .map((c) => c.text || "")
        .join("")
    );
  }
  return json.choices?.[0]?.message?.content || "";
}

async function runBlindQuestion({
  baseUrl,
  protocol,
  modelName,
  bodyPatch,
  apiKey,
  question,
  maxTokens,
  timeoutSec,
  stream,
  signal,
}) {
  const url = buildSelfTestEndpoint(baseUrl, protocol);
  const t0 = performance.now();
  const timerCtrl = new AbortController();
  const isMultiTurn = Array.isArray(question.turns) && question.turns.length > 1;
  const effectiveTimeoutMs = (isMultiTurn ? Math.max(timeoutSec, 90) : timeoutSec) * 1000;
  const timer = setTimeout(() => timerCtrl.abort(Error("timeout")), effectiveTimeoutMs);
  const onParentAbort = () => timerCtrl.abort(Error("aborted"));
  signal?.addEventListener("abort", onParentAbort, { once: true });

  const headers = { "Content-Type": "application/json" };
  if (protocol === "anthropic") {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else {
    headers["Authorization"] = `Bearer ${apiKey}`;
  }

  let status = 0;
  try {
    const history = [];
    if (isMultiTurn) {
      // Execute intermediate setup turns sequentially without heavy reasoning budget
      for (let ti = 0; ti < question.turns.length - 1; ti++) {
        const turnMsg = { role: "user", content: question.turns[ti] };
        const turnBody = buildProtocolBody({
          protocol,
          modelName,
          messages: [...history, turnMsg],
          maxTokens: 256,
          stream: false,
        });
        const turnRes = await fetch(url, {
          method: "POST",
          headers,
          body: JSON.stringify(turnBody),
          signal: timerCtrl.signal,
        });
        status = turnRes.status;
        if (!turnRes.ok) {
          const errText = await turnRes.text().catch(() => "");
          return {
            sample_id: question.sample_id,
            dataset: question.dataset,
            error: status === 429 ? "rate_limit" : "http",
            http_status: status,
            error_detail: errText.slice(0, 240),
            latency_ms: Math.round(performance.now() - t0),
          };
        }
        const turnJson = await turnRes.json();
        const reply = extractNonStreamReply(turnJson, protocol) || "已收到";
        history.push(turnMsg, { role: "assistant", content: reply });
      }
    }

    const finalPrompt = isMultiTurn
      ? question.turns[question.turns.length - 1]
      : question.prompt;
    const finalMessages = [...history, { role: "user", content: finalPrompt }];
    const body = buildProtocolBody({
      protocol,
      modelName,
      messages: finalMessages,
      maxTokens,
      stream,
      bodyPatch,
    });
    const tFinal = performance.now();
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: timerCtrl.signal,
    });
    status = res.status;
    if (!res.ok) {
      const errText = await res.text().catch(() => "");
      return {
        sample_id: question.sample_id,
        dataset: question.dataset,
        error: status === 429 ? "rate_limit" : "http",
        http_status: status,
        error_detail: errText.slice(0, 240),
        latency_ms: Math.round(performance.now() - tFinal),
      };
    }

    let text = "";
    let finishReason = null;
    let reportedModel = null;
    let ttftMs = null;
    let input = null,
      output = null,
      total = null;

    const ctype = (res.headers.get("content-type") || "").toLowerCase();
    if (stream && ctype.includes("text/event-stream") && res.body) {
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        const lines = buf.split(/\r?\n/);
        buf = lines.pop() || "";
        for (const line of lines) {
          if (!line.startsWith("data:")) continue;
          const payload = line.slice(5).trim();
          if (!payload || payload === "[DONE]") continue;
          try {
            const ev = JSON.parse(payload);
            if (ev.model && !reportedModel) reportedModel = String(ev.model);
            if (ev.response?.model && !reportedModel) reportedModel = String(ev.response.model);
            if (ev.message?.model && !reportedModel) reportedModel = String(ev.message.model);

            const choice = ev.choices?.[0];
            if (
              ttftMs == null &&
              (choice?.delta?.content ||
                choice?.delta?.reasoning_content ||
                choice?.delta?.reasoning)
            ) {
              ttftMs = Math.round(performance.now() - tFinal);
            }
            if (choice?.delta?.content) {
              text += choice.delta.content;
            }
            if (choice?.finish_reason) finishReason = choice.finish_reason;

            if (ev.type === "response.output_text.delta" && ev.delta) {
              if (ttftMs == null) ttftMs = Math.round(performance.now() - tFinal);
              text += ev.delta;
            }
            if (ev.type === "response.completed") {
              finishReason = ev.response?.status === "completed" ? "stop" : ev.response?.incomplete_details?.reason || "unknown";
            }

            if (
              ev.type === "content_block_delta" &&
              (ev.delta?.text || ev.delta?.thinking)
            ) {
              if (ttftMs == null) ttftMs = Math.round(performance.now() - tFinal);
              if (ev.delta?.text) text += ev.delta.text;
            }
            if (ev.type === "message_delta" && ev.delta?.stop_reason) {
              finishReason = ev.delta.stop_reason;
            }

            const u = ev.usage || ev.response?.usage || ev.message?.usage;
            if (u) {
              const iTok = u.prompt_tokens ?? u.input_tokens;
              const oTok = u.completion_tokens ?? u.output_tokens;
              const tTok = u.total_tokens;
              if (Number.isSafeInteger(iTok) && iTok >= 0) input = iTok;
              if (Number.isSafeInteger(oTok) && oTok >= 0) output = oTok;
              if (Number.isSafeInteger(tTok) && tTok >= 0) total = tTok;
            }
          } catch {}
        }
      }
    } else {
      const json = await res.json();
      ttftMs = Math.round(performance.now() - tFinal);
      reportedModel = json.model ? String(json.model) : null;
      if (protocol === "anthropic") {
        text = (json.content || []).map((c) => c.text || "").join("");
        finishReason = json.stop_reason || null;
      } else if (protocol === "responses") {
        text =
          json.output_text ||
          (json.output || [])
            .flatMap((o) => o.content || [])
            .map((c) => c.text || "")
            .join("");
        finishReason = json.status === "completed" ? "stop" : json.incomplete_details?.reason || "unknown";
      } else {
        const ch = json.choices?.[0];
        text = ch?.message?.content || "";
        finishReason = ch?.finish_reason || null;
      }
      const u = json.usage;
      if (u) {
        const iTok = u.prompt_tokens ?? u.input_tokens;
        const oTok = u.completion_tokens ?? u.output_tokens;
        const tTok = u.total_tokens;
        if (Number.isSafeInteger(iTok) && iTok >= 0) input = iTok;
        if (Number.isSafeInteger(oTok) && oTok >= 0) output = oTok;
        if (Number.isSafeInteger(tTok) && tTok >= 0) total = tTok;
      }
    }

    const latencyMs = Math.round(performance.now() - tFinal);
    if (finishReason === "length") finishReason = "max_tokens";
    const hasUsage = (input ?? 0) > 0 || (output ?? 0) > 0 || (total ?? 0) > 0;

    // Transiently carries response_text ONLY for backend blind grading; backend discards it immediately after scoring!
    const sub = {
      sample_id: question.sample_id,
      dataset: question.dataset,
      response_text: text,
      finish_reason: finishReason,
      latency_ms: latencyMs,
    };
    if (ttftMs != null) sub.ttft_ms = ttftMs;
    if (reportedModel) sub.reported_model = reportedModel.slice(0, 120);
    if (hasUsage) {
      if (input != null) sub.input = input;
      if (output != null) sub.output = output;
      if (total != null) sub.total = total;
    }
    return sub;
  } catch (err) {
    const isTimeout = timerCtrl.signal.reason?.message === "timeout";
    const errClass = isTimeout
      ? "timeout"
      : signal?.aborted
        ? "aborted"
        : classifyClientError(err, status);
    return {
      sample_id: question.sample_id,
      dataset: question.dataset,
      error: errClass,
      latency_ms: Math.round(performance.now() - t0),
    };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onParentAbort);
  }
}

function askInlineConfirm(container, { title, bodyHtml, choices }) {
  return new Promise((resolve) => {
    container.classList.remove("hidden");
    const card = document.createElement("div");
    card.className = "effort-confirm-card";
    card.innerHTML = `
      <h3>${esc(title)}</h3>
      <div>${bodyHtml}</div>
      <div class="effort-confirm-actions">
        ${choices
          .map(
            (c) =>
              `<button type="button" class="${c.primary ? "dark" : "chip-btn"}" data-confirm-val="${esc(c.value)}"${c.danger ? ' style="color:var(--red)"' : ""}>${esc(c.label)}</button>`,
          )
          .join("")}
      </div>
    `;
    container.innerHTML = "";
    container.appendChild(card);
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      modal.removeEventListener("close", onClose);
      resolve(val);
    };
    const onClose = () => finish("cancel");
    modal.addEventListener("close", onClose, { once: true });
    card.onclick = (e) => {
      const btn = e.target.closest("[data-confirm-val]");
      if (!btn) return;
      finish(btn.dataset.confirmVal);
    };
  });
}

function openSelfTest(presetStationId = null, opts = {}) {
  if (!currentUser) {
    openAuthModal(
      "login",
      () => openSelfTest(presetStationId, opts),
      "请先注册并登录账号后再发起前端自测（每账号每日最多提交 3 份，同时受 IP 级频率与每日上限保护）。",
    );
    return;
  }
  const stations = data?.stations || [];
  const defaultModel = models[0] || "gpt-4o-mini";
  const defaultEdition = edition.value || "Standard 01";
  const isAdminUser = Boolean(currentUser.is_admin);
  const initPreset = isAdminUser && opts.preset ? sanitizeAdminPreset(opts.preset) : null;
  let officialMode = isAdminUser && Boolean(opts.officialMode);
  const savedPresets = isAdminUser ? loadAdminPresets() : [];
  const initStationId = initPreset ? initPreset.station_id : presetStationId;
  const initStationName = initPreset
    ? initPreset.station_name
    : officialMode
      ? "官方 API 实测"
      : "";
  const initBaseUrl = initPreset ? initPreset.base_url : "";
  const initProtocol = initPreset ? initPreset.protocol : "chat";
  const initReqModel = initPreset?.requested_model || defaultModel;
  const initTargetModel =
    initPreset?.target_model && initPreset.target_model !== initReqModel
      ? initPreset.target_model
      : "";
  const initApiKey = initPreset?.api_key || "";
  const initEdition = initPreset?.edition || defaultEdition;
  const initCount = initPreset?.count || 25;
  const initMaxTokens = initPreset?.max_tokens || 8000;
  const initTimeout = initPreset?.timeout || 45;
  const initStream = initPreset ? initPreset.stream : true;
  const initEfforts = initPreset ? normalizeEfforts(initPreset.efforts) : [];
  const initPublishOfficial = true;
  const quotaExhausted = !isAdminUser && currentUser.daily_remaining <= 0;

  show(`
    <h2>${officialMode ? "管理员官方基准自测 · 直接上报官方对照数据" : "前端自测 · 后端随机抽题 + 盲评入审"}</h2>
    <div class="st-security-banner">
      <strong>${isAdminUser ? "管理员模式 · 无提交限额与 IP 限流 · 可直接上报官方基准数据" : `账号：${esc(currentUser.username)} · 今日剩余配额 ${currentUser.daily_remaining} / ${currentUser.daily_limit} 份（同时受 IP 级防刷限制）`}</strong><br/>
      ① 后端随机抽题并签发一次性 <code>session_id</code>（不下发答案）→ ② 浏览器用你的 API Key 直连目标接口（Key 永不发往后端，测完即清）→ ③ 后端纯 JS 评分器算分后立即丢弃回复正文 → ④ ${officialMode ? "写入<strong>官方基准对照曲线</strong>并保留脱敏审计记录" : "脱敏成绩进入<strong>待审核队列</strong>"}。
    </div>
    ${
      isAdminUser
        ? `<div class="bar" style="margin-bottom:8px;flex-wrap:wrap">
            <span class="sub">测试目标类型：</span>
            <div class="seg-pills" id="st-target-mode">
              <button type="button" data-st-mode="station" class="${!officialMode ? "active" : ""}">中转站自测</button>
              <button type="button" data-st-mode="official" class="${officialMode ? "active" : ""}">官方基准实测</button>
            </div>
            <span class="push"></span>
            <select id="st-preset-select" style="max-width:230px;padding:5px 8px;font-size:12px" title="从本机 Cookie 已保存配置中一键填充（通用，不区分官方与中转站）">
              <option value="">从本机配置复制填充（${savedPresets.length}）…</option>
              ${savedPresets
                .map(
                  (p) =>
                    `<option value="${esc(p.id)}" ${initPreset?.id === p.id ? "selected" : ""}>${esc(p.name)}</option>`,
                )
                .join("")}
            </select>
            <button type="button" class="chip-btn" id="st-preset-save">保存配置到 Cookie</button>
            <button type="button" class="chip-btn" id="st-preset-copy">复制配置</button>
          </div>`
        : ""
    }
    ${quotaExhausted ? `<div class="pop-item" style="border-color:var(--red);color:var(--red);margin-bottom:10px">今日账号自测提交次数已用完（${currentUser.daily_limit}/${currentUser.daily_limit}），请明天再试。</div>` : ""}
    <form id="selftest-form" style="max-width:none">
      <div class="st-grid-2">
        <label id="st-station-pick-wrap" class="${officialMode ? "hidden" : ""}">
          <span>选择已审核中转站（或自定义）</span>
          <select name="station_pick" id="st-station-pick">
            <option value="">自定义 HTTPS 中转站地址</option>
            ${stations.map((s) => `<option value="${s.id}" ${Number(initStationId) === s.id ? "selected" : ""}>#${s.id} ${esc(s.name)}${s.canonical_base_url ? ` (${esc(s.canonical_base_url)})` : "（无公开链接）"}</option>`).join("")}
          </select>
        </label>
        ${
          isAdminUser
            ? `<label id="st-target-model-wrap">
                <span>对标榜单模型名（留空则与请求模型相同）</span>
                <input name="target_model" id="st-target-model" maxlength="120" list="st-model-list" value="${esc(initTargetModel)}" placeholder="例如 Model Alpha 或留空（解决中转站模型别名不一致）" />
              </label>`
            : ""
        }
        <label>
          <span id="st-name-label">${officialMode ? "官方渠道 / 订阅标签 *" : "中转站名称（用于脱敏报告标识）"}</span>
          <input name="station_name" id="st-station-name" required maxlength="120" value="${esc(initStationName)}" placeholder="${officialMode ? "例如：OpenAI 官方 API / DeepSeek 官方直连" : "例如：自测中转站 A"}" />
        </label>
        <label>
          <span id="st-url-label">${officialMode ? "官方 API Base URL（支持 HTTPS，本地可用 HTTP）*" : "中转站 Base URL（支持 HTTPS，本地可用 HTTP）*"}</span>
          <input name="base_url" id="st-base-url" type="url" required value="${esc(initBaseUrl)}" placeholder="${officialMode ? "https://api.openai.com/v1 或 http://127.0.0.1:8317/v1" : "https://api.example.com/v1 或 http://127.0.0.1:8317/v1"}" />
          <small id="st-http-warn" class="hidden" style="color:var(--amber);margin-top:4px;display:block"></small>
        </label>
        <label>
          <span>接口协议</span>
          <select name="protocol" id="st-protocol">
            <option value="chat" ${initProtocol === "chat" ? "selected" : ""}>OpenAI Chat Completions (/chat/completions)</option>
            <option value="responses" ${initProtocol === "responses" ? "selected" : ""}>OpenAI Responses (/responses)</option>
            <option value="anthropic" ${initProtocol === "anthropic" ? "selected" : ""}>Anthropic Messages (/messages)</option>
          </select>
        </label>
        <label>
          <span>请求模型名 *</span>
          <input name="requested_model" id="st-req-model" required maxlength="120" list="st-model-list" value="${esc(initReqModel)}" placeholder="例如 gpt-4o-mini / claude-sonnet-4-5" />
          <select id="st-model-pick" class="hidden" style="margin-top:6px;font-size:12px" aria-label="从站点模型列表快速选择"></select>
        </label>
        <label>
          <span>API Key（仅浏览器直连，绝不发往后端；管理员可随配置存本机 Cookie 并随时修改）*</span>
          <div class="bar" style="gap:6px">
            <input name="api_key" id="st-api-key" type="password" required autocomplete="off" spellcheck="false" value="${esc(initApiKey)}" placeholder="sk-...（填完自动拉取模型列表）" style="flex:1;min-width:0" />
            <button type="button" class="chip-btn" id="st-key-toggle" style="padding:6px 9px;font-size:12px" title="显示或隐藏 API Key">显示</button>
          </div>
        </label>
        <label>
          <span>归属测试批次</span>
          <input name="edition" required maxlength="120" value="${esc(initEdition)}" />
        </label>
        <label>
          <span>总抽题数（10–50 题，5维度均衡）/ max_tokens / 超时(s)</span>
          <div class="bar" style="gap:6px">
            <input name="count" type="number" min="10" max="50" value="${initCount}" style="width:31%" title="本次自测总题数（10–50 题，后端在全部 5 个 EvalScope 维度均衡抽取）" />
            <input name="max_tokens" type="number" min="32" max="32768" value="${initMaxTokens}" style="width:33%" title="基础 max_tokens（高思考档位会自动抬高下限）" />
            <input name="timeout" type="number" min="5" max="180" value="${initTimeout}" style="width:31%" title="单题超时秒数" />
          </div>
        </label>
      </div>
      <datalist id="st-model-list">
        ${models.map((m) => `<option value="${esc(m)}"></option>`).join("")}
      </datalist>
      <div class="effort-section">
        <div class="bar" style="gap:8px;flex-wrap:wrap">
          <span style="font-size:13px;font-weight:600">推理 / 思考档位（可选，多选将复用同一套题对比；全部不勾 = 默认无分级兜底）</span>
          <span class="push"></span>
          <span id="st-model-cache-status" class="sub" style="font-size:11.5px"></span>
          <button type="button" class="chip-btn" id="st-probe-models" title="直连站点 /models 拉取最新模型列表并缓存到本机 Cookie（不含 API Key）">拉取模型列表</button>
        </div>
        <div class="effort-pills" id="st-effort-pills">
          ${EFFORT_TIERS.map(
            (t) => `<label class="effort-pill"><input type="checkbox" name="effort" value="${t}" ${initEfforts.includes(t) ? "checked" : ""} /><span>${t}</span></label>`,
          ).join("")}
        </div>
        <div class="effort-preview-box" id="st-effort-preview"></div>
      </div>
      <div class="sub">
        抽题策略：单次抽取 <b>10–50</b> 题，由后端按 <b>25% 严苛指令(IFEval 2–4约束) · 20% 科学(SuperGPQA 10选1为主) · 20% 综合(SuperGPQA/MMLU-Pro) · 20% 中文高阶(C-Eval) · 15% 数学(MATH-500为主+少量AIME)</b> 权重自动随机抽取（公开 ${bankInfo.total} 题${bankInfo.private_count ? ` + 私有防作弊 ${bankInfo.private_count} 题` : ""}），兼顾高区分度与低 Token 成本，并隐蔽混入选项重排、动态出题与多轮拆分探针。
      </div>
      <label class="check-inline">
        <input type="checkbox" name="stream" ${initStream ? "checked" : ""} />
        <span>开启流式响应（<code>stream=true</code>，采集首字延迟 TTFT 与输出速度）</span>
      </label>
      ${
        isAdminUser
          ? `<label class="check-inline ${officialMode ? "" : "hidden"}" id="st-publish-official-wrap">
              <input type="checkbox" name="publish_official" ${initPublishOfficial ? "checked" : ""} />
              <span>测完立即上报并公开为<strong>官方基准对照数据</strong>（写入趋势图官方虚线与榜单官方差值；取消勾选则先入待审队列）</span>
            </label>`
          : ""
      }
      <div class="bar">
        <button type="submit" class="dark" id="st-run-btn" ${quotaExhausted ? "disabled" : ""}>${officialMode ? "开始官方基准自测并上报" : "随机抽题并开始直连自测"}</button>
        <button type="button" class="chip-btn hidden" id="st-abort-btn">中止测试</button>
      </div>
    </form>
    <div id="st-live-box" class="hidden"></div>
  `);

  const f = $("#selftest-form");
  let probedModels = [];
  let cachedModelMeta = null;
  let isFetchingModels = false;
  let autoFetchedKeySig = "";
  let autoFetchTimer = null;

  const getSelectedEfforts = () =>
    normalizeEfforts(
      [...f.querySelectorAll('input[name="effort"]:checked')].map((el) => el.value),
    );

  const syncModelPickerUi = (sourceLabel = "") => {
    const dl = $("#st-model-list");
    const mp = $("#st-model-pick");
    const statusEl = $("#st-model-cache-status");
    const btn = $("#st-probe-models");
    const curVal = String(f.elements.requested_model?.value || "").trim();

    if (dl) {
      const merged = [...new Set([...probedModels, ...models])];
      dl.innerHTML = merged.map((m) => `<option value="${esc(m)}"></option>`).join("");
    }
    if (mp) {
      if (probedModels.length) {
        mp.classList.remove("hidden");
        mp.innerHTML =
          `<option value="">从已获取模型列表快速选择（${probedModels.length} 个）…</option>` +
          probedModels
            .map(
              (m) =>
                `<option value="${esc(m)}" ${m === curVal ? "selected" : ""}>${esc(m)}</option>`,
            )
            .join("");
      } else {
        mp.classList.add("hidden");
        mp.innerHTML = "";
      }
    }
    if (btn && !isFetchingModels) {
      btn.textContent = probedModels.length ? "刷新模型列表" : "拉取模型列表";
    }
    if (statusEl) {
      if (sourceLabel) {
        statusEl.textContent = sourceLabel;
      } else if (cachedModelMeta && probedModels.length) {
        const hhmm = cachedModelMeta.fetched_at
          ? date(cachedModelMeta.fetched_at).slice(11, 16)
          : "";
        statusEl.textContent = `Cookie 缓存 · ${probedModels.length}${cachedModelMeta.truncated ? "/" + cachedModelMeta.total : ""} 个模型${hhmm ? ` (${hhmm})` : ""}`;
      } else {
        statusEl.textContent = "填完 Key 后自动拉取并缓存到 Cookie";
      }
    }
  };

  const renderEffortPreview = () => {
    const box = $("#st-effort-preview");
    if (!box) return;
    const baseModel = String(f.elements.requested_model?.value || "").trim() || "model";
    const protocol = String(f.elements.protocol?.value || "chat");
    const chosen = getSelectedEfforts();
    const probeHint = probedModels.length
      ? `<span class="pill-sm info">已载入站点 ${probedModels.length} 个模型${cachedModelMeta ? "（Cookie 缓存）" : ""}</span>`
      : "";
    if (!chosen.length) {
      box.innerHTML = `<div class="effort-preview-row"><span class="pill-sm ok">默认无分级兜底</span><span>未勾选档位，将直接按基础模型 <code>${esc(baseModel)}</code> 发起标准评测，不附加思考档位参数。</span>${probeHint}</div>`;
      return;
    }
    const plans = chosen.map((tier) =>
      resolveEffortMapping({ baseModel, protocol, effort: tier, availableModels: probedModels }),
    );
    const hasUnsupported = plans.some((p) => !p.supported);
    box.innerHTML = `
      ${plans
        .map(
          (p) => `<div class="effort-preview-row">
            <span class="pill-sm ${p.supported ? (p.mode === "model_suffix" ? "ok" : "info") : "warn"}">${esc(p.effort)}</span>
            <span>${p.supported ? esc(p.note) : `⚠ ${esc(p.note)}`}</span>
            ${p.supported ? `<span class="mono" style="color:var(--text-3)">max_tokens≥${p.minMaxTokens}</span>` : ""}
          </div>`,
        )
        .join("")}
      <div class="sub" style="margin-top:4px">
        ${chosen.length > 1 ? `<b>同题多档对比</b>：本次仅抽取 1 套题，${chosen.length} 个档位将依次评测完全相同的题目。` : ""}
        ${hasUnsupported ? `<span style="color:var(--amber)">存在该模型无原生支持的档位，点击开始后将请您确认是否改走默认兜底或跳过。</span>` : ""}
        ${probeHint}
      </div>
    `;
  };

  const updateHttpDomainWarning = () => {
    const warnEl = $("#st-http-warn");
    if (!warnEl) return;
    const raw = String(f.elements.base_url?.value || "").trim();
    if (isInsecureHttpDomain(raw)) {
      warnEl.classList.remove("hidden");
      warnEl.textContent =
        "⚠ 不安全提示：检测到公网域名使用明文 HTTP，API Key 传输存在泄露风险，建议改用 HTTPS（本地 IP / localhost 可直接放行）。";
    } else {
      warnEl.classList.add("hidden");
      warnEl.textContent = "";
    }
  };

  const hydrateModelsFromCookie = () => {
    updateHttpDomainWarning();
    const urlVal = String(f.elements.base_url?.value || "").trim();
    const cached = loadModelCache(urlVal);
    if (cached && cached.models.length) {
      probedModels = cached.models;
      cachedModelMeta = cached;
      syncModelPickerUi();
    } else {
      probedModels = [];
      cachedModelMeta = null;
      syncModelPickerUi();
    }
    renderEffortPreview();
    return Boolean(cached && cached.models.length);
  };

  const fetchModelsFromRelay = async ({ force = false, silent = false } = {}) => {
    if (isFetchingModels) return;
    if (!silent) msg.textContent = "";
    const keyVal = String(f.elements.api_key?.value || "").trim();
    if (!keyVal) {
      if (!silent) {
        msg.textContent = "请先填入 API Key，再拉取站点模型列表（仅浏览器内存直连，不存 Cookie）";
      }
      return;
    }
    let baseUrl;
    try {
      baseUrl = normalizeBaseUrl(f.elements.base_url?.value);
    } catch (err) {
      if (!silent) msg.textContent = err.message;
      return;
    }

    if (isInsecureHttpDomain(baseUrl)) {
      if (silent) {
        syncModelPickerUi("⚠ 公网 HTTP 域名不安全，未自动发送 Key 拉取模型，建议改用 HTTPS");
        return;
      }
      const httpDecision = await askInlineConfirm($("#st-live-box"), {
        title: "安全提示：目标地址为明文 HTTP 域名",
        bodyHtml: `
          <p>当前填写的 <code>${esc(baseUrl)}</code> 是公网明文 HTTP 域名，拉取模型列表会明文发送你的 API Key，存在泄露风险${location.protocol === "https:" ? "（且当前 HTTPS 页面可能被浏览器混合内容策略拦截）" : ""}。</p>
          <p>建议改用 HTTPS，或确认后继续：</p>
        `,
        choices: [
          { label: "自动改为 HTTPS 并拉取", value: "switch_https", primary: true },
          { label: "仍然使用 HTTP 继续", value: "proceed_http" },
          { label: "取消", value: "cancel" },
        ],
      });
      $("#st-live-box").classList.add("hidden");
      $("#st-live-box").innerHTML = "";
      if (httpDecision === "cancel") return;
      if (httpDecision === "switch_https") {
        baseUrl = baseUrl.replace(/^http:\/\//i, "https://");
        $("#st-base-url").value = baseUrl;
        updateHttpDomainWarning();
      }
    }

    // When not forcing refresh, reuse Cookie cache immediately (e.g. copied preset re-run)
    if (!force) {
      const existing = loadModelCache(baseUrl);
      if (existing && existing.models.length) {
        probedModels = existing.models;
        cachedModelMeta = existing;
        syncModelPickerUi();
        renderEffortPreview();
        return;
      }
    }

    const sig = `${baseUrl}|${keyVal.length}`;
    if (!force && autoFetchedKeySig === sig) return;
    autoFetchedKeySig = sig;

    const btn = $("#st-probe-models");
    const protocol = String(f.elements.protocol?.value || "chat");
    isFetchingModels = true;
    if (btn) {
      btn.disabled = true;
      btn.textContent = "拉取中…";
    }
    syncModelPickerUi("正在拉取站点 /models…");
    try {
      const doFetch = (hdrs) => fetch(`${baseUrl}/models`, { headers: hdrs });
      let res =
        protocol === "anthropic"
          ? await doFetch({ "x-api-key": keyVal, "anthropic-version": "2023-06-01" })
          : await doFetch({ Authorization: `Bearer ${keyVal}` });
      if (!res.ok && protocol === "anthropic") {
        res = await doFetch({ Authorization: `Bearer ${keyVal}` });
      }
      if (!res.ok) throw Error(`GET /models 返回 HTTP ${res.status}`);
      const j = await res.json();
      const ids = (Array.isArray(j?.data) ? j.data : Array.isArray(j) ? j : [])
        .map((x) => (typeof x === "string" ? x : x?.id))
        .filter(Boolean);
      const uniqueIds = [...new Set(ids)].sort((a, b) => a.localeCompare(b));
      if (!uniqueIds.length) throw Error("接口返回的模型列表为空");

      const saved = saveModelCache(baseUrl, uniqueIds, f.elements.requested_model?.value || "");
      probedModels = saved ? saved.models : uniqueIds;
      cachedModelMeta = saved;
      syncModelPickerUi(
        `已拉取 ${uniqueIds.length} 个模型并写入 Cookie${saved?.truncated ? `（缓存前 ${saved.models.length} 个）` : ""}`,
      );
      renderEffortPreview();
      const base = parseModelEffort(f.elements.requested_model?.value || "").base.replace(
        /-(low|medium|high|xhigh|max)$/i,
        "",
      );
      const matched = EFFORT_TIERS.filter((t) =>
        probedModels.some((id) => id.toLowerCase() === `${base}-${t}`.toLowerCase()),
      );
      if (!silent) {
        msg.textContent = matched.length
          ? `已拉取 ${uniqueIds.length} 个模型并缓存到本机 Cookie，发现后缀分档：${matched.join(" / ")}`
          : `已拉取 ${uniqueIds.length} 个模型并缓存到本机 Cookie，可直接从下拉列表选择`;
      }
    } catch (err) {
      syncModelPickerUi(probedModels.length ? "" : "自动拉取失败，可手动输入模型或点刷新重试");
      if (!silent) {
        msg.textContent = `拉取 /models 失败：${err.message}（不影响手动输入模型名直接测试）`;
      }
    } finally {
      isFetchingModels = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = probedModels.length ? "刷新模型列表" : "拉取模型列表";
      }
    }
  };

  const scheduleAutoFetchModels = () => {
    clearTimeout(autoFetchTimer);
    const keyVal = String(f.elements.api_key?.value || "").trim();
    const urlVal = String(f.elements.base_url?.value || "").trim();
    if (keyVal.length < 8 || !urlVal) return;
    if (loadModelCache(urlVal)) return;
    autoFetchTimer = setTimeout(() => {
      if (!modal.open || $("#selftest-form") !== f) return;
      fetchModelsFromRelay({ force: false, silent: true });
    }, 650);
  };

  $("#st-model-pick").onchange = (e) => {
    const val = e.target.value;
    if (!val) return;
    $("#st-req-model").value = val;
    renderEffortPreview();
  };
  $("#st-effort-pills").onchange = renderEffortPreview;
  $("#st-req-model").oninput = () => {
    const mp = $("#st-model-pick");
    if (mp && !mp.classList.contains("hidden")) {
      const cur = $("#st-req-model").value.trim();
      mp.value = probedModels.includes(cur) ? cur : "";
    }
    renderEffortPreview();
  };
  $("#st-protocol").onchange = renderEffortPreview;
  $("#st-probe-models").onclick = () => fetchModelsFromRelay({ force: true, silent: false });
  $("#st-key-toggle").onclick = () => {
    const inp = $("#st-api-key");
    const showKey = inp.type === "password";
    inp.type = showKey ? "text" : "password";
    $("#st-key-toggle").textContent = showKey ? "隐藏" : "显示";
  };
  $("#st-api-key").oninput = scheduleAutoFetchModels;
  $("#st-api-key").onblur = () => {
    clearTimeout(autoFetchTimer);
    const keyVal = String(f.elements.api_key?.value || "").trim();
    const urlVal = String(f.elements.base_url?.value || "").trim();
    if (keyVal.length >= 8 && urlVal && !loadModelCache(urlVal)) {
      fetchModelsFromRelay({ force: false, silent: true });
    }
  };

  const readCurrentFormPreset = ({ includeKey = true } = {}) => {
    const fd = new FormData(f);
    const stationPick = String(fd.get("station_pick") || "");
    const stationName = String(fd.get("station_name") || "").trim();
    const reqModel = String(fd.get("requested_model") || "").trim();
    const efforts = getSelectedEfforts();
    return sanitizeAdminPreset({
      name: [stationName || "自测配置", reqModel]
        .filter(Boolean)
        .join(" · "),
      station_id: stationPick ? Number(stationPick) : null,
      station_name: stationName,
      base_url: String(fd.get("base_url") || "").trim(),
      protocol: String(fd.get("protocol") || "chat"),
      requested_model: reqModel,
      target_model: String(fd.get("target_model") || "").trim(),
      api_key: includeKey ? String(fd.get("api_key") || "").trim() : "",
      edition: String(fd.get("edition") || defaultEdition).trim(),
      count: Number(fd.get("count") || 25),
      max_tokens: Number(fd.get("max_tokens") || 8000),
      timeout: Number(fd.get("timeout") || 45),
      stream: Boolean(f.elements.stream?.checked),
      efforts,
    });
  };

  if (isAdminUser) {
    $("#st-target-mode").onclick = (e) => {
      const btn = e.target.closest("[data-st-mode]");
      if (!btn) return;
      const nextOfficial = btn.dataset.stMode === "official";
      if (nextOfficial === officialMode) return;
      const curSnap = readCurrentFormPreset({ includeKey: true });
      openSelfTest(curSnap.station_id ?? presetStationId, {
        officialMode: nextOfficial,
        preset: curSnap.base_url || curSnap.requested_model ? curSnap : null,
      });
    };
    $("#st-preset-select").onchange = (e) => {
      const pid = e.target.value;
      if (!pid) return;
      const chosen = loadAdminPresets().find((p) => p.id === pid);
      if (chosen) {
        openSelfTest(chosen.station_id, { officialMode, preset: chosen });
        msg.textContent = chosen.api_key
          ? `已从本机配置「${chosen.name}」填充（含本机保存的 API Key，可手动修改）`
          : `已从本机配置「${chosen.name}」填充，填入 API Key 即可重跑`;
      }
    };
    $("#st-preset-save").onclick = () => {
      const snap = readCurrentFormPreset({ includeKey: true });
      if (!snap.base_url || !snap.requested_model) {
        msg.textContent = "请至少填写 Base URL 和请求模型名后再保存配置";
        return;
      }
      const res = upsertAdminPreset(snap);
      const listNow = loadAdminPresets();
      const sel = $("#st-preset-select");
      sel.innerHTML =
        `<option value="">从本机配置复制填充（${listNow.length}）…</option>` +
        listNow
          .map(
            (p) =>
              `<option value="${esc(p.id)}" ${p.id === res.preset.id ? "selected" : ""}>${esc(p.name)}</option>`,
          )
          .join("");
      msg.textContent = `已保存配置「${res.preset.name}」到本机 Cookie（${res.preset.api_key ? "含 API Key，仅存本机" : "未填 Key"}，共 ${res.count} 条）`;
    };
    $("#st-preset-copy").onclick = async () => {
      const snap = readCurrentFormPreset({ includeKey: false });
      delete snap.api_key;
      await copyText(JSON.stringify(snap, null, 2));
      msg.textContent = "已复制当前通用脱敏配置 JSON（不含 API Key）到剪贴板";
    };
  }

  const pick = $("#st-station-pick");
  const syncPick = () => {
    if (officialMode) return;
    const st = stations.find((s) => String(s.id) === pick.value);
    if (st) {
      $("#st-station-name").value = st.name;
      if (st.canonical_base_url) {
        $("#st-base-url").value = st.canonical_base_url;
      }
    }
    hydrateModelsFromCookie();
  };
  pick.onchange = syncPick;
  $("#st-base-url").oninput = () => {
    if (!officialMode && pick.value) {
      const st = stations.find((s) => String(s.id) === pick.value);
      if (st && st.canonical_base_url && $("#st-base-url").value.trim() !== st.canonical_base_url) {
        pick.value = "";
      }
    }
    hydrateModelsFromCookie();
  };
  $("#st-base-url").onblur = () => {
    if (!hydrateModelsFromCookie()) {
      scheduleAutoFetchModels();
    }
  };
  if (initStationId && !officialMode && !initPreset) syncPick();
  else hydrateModelsFromCookie();
  if (initPreset && !initApiKey) f.elements.api_key?.focus();

  f.onsubmit = async (e) => {
    e.preventDefault();
    msg.textContent = "";
    const fd = new FormData(f);
    let key = String(fd.get("api_key") || "").trim();
    if (!key) return (msg.textContent = "请填写 API Key");

    let baseUrl;
    try {
      baseUrl = normalizeBaseUrl(fd.get("base_url"));
    } catch (err) {
      key = "";
      return (msg.textContent = err.message);
    }

    const stationPick = officialMode ? "" : String(fd.get("station_pick") || "");
    const stationId = stationPick ? Number(stationPick) : null;
    const stationName =
      String(fd.get("station_name") || "").trim() ||
      (officialMode ? "官方 API 实测" : new URL(baseUrl).hostname);
    const protocol = String(fd.get("protocol") || "chat");
    const requestedModel = String(fd.get("requested_model") || "").trim();
    const rawTargetModel = isAdminUser
      ? String(fd.get("target_model") || "").trim()
      : "";
    const targetModel = rawTargetModel || requestedModel;
    const publishOfficial =
      officialMode && Boolean(f.elements.publish_official?.checked);
    const targetEdition = String(fd.get("edition") || defaultEdition).trim();
    const count = Math.max(10, Math.min(50, Number(fd.get("count") || 25)));
    const maxTokens = Math.max(32, Math.min(32768, Number(fd.get("max_tokens") || 8000)));
    const timeoutSec = Math.max(5, Math.min(180, Number(fd.get("timeout") || 45)));
    const stream = f.elements.stream.checked;
    const selectedEfforts = getSelectedEfforts();

    const runBtn = $("#st-run-btn");
    const abortBtn = $("#st-abort-btn");
    const liveBox = $("#st-live-box");

    // Insecure HTTP domain warning (local / IP HTTP passes directly without prompt)
    if (isInsecureHttpDomain(baseUrl)) {
      runBtn.disabled = true;
      const httpChoice = await askInlineConfirm(liveBox, {
        title: "安全提示：目标地址为明文 HTTP 域名",
        bodyHtml: `
          <p>当前目标地址 <code>${esc(baseUrl)}</code> 为公网明文 HTTP 域名，发送请求时 API Key 将明文传输，存在窃听与泄露风险${location.protocol === "https:" ? "；且当前站点为 HTTPS，浏览器可能拦截混合内容请求" : ""}。</p>
          <p>本地地址（<code>127.0.0.1</code> / <code>localhost</code> / 局域网 IP）可直接放行；公网域名强烈建议改用 HTTPS：</p>
        `,
        choices: [
          { label: "自动改为 HTTPS 并继续", value: "switch_https", primary: true },
          { label: "已知晓风险，仍用 HTTP 继续", value: "proceed_http" },
          { label: "取消并修改地址", value: "cancel" },
        ],
      });
      if (httpChoice === "cancel") {
        key = "";
        runBtn.disabled = false;
        liveBox.classList.add("hidden");
        liveBox.innerHTML = "";
        return;
      }
      if (httpChoice === "switch_https") {
        baseUrl = baseUrl.replace(/^http:\/\//i, "https://");
        $("#st-base-url").value = baseUrl;
        updateHttpDomainWarning();
      }
      liveBox.classList.add("hidden");
      liveBox.innerHTML = "";
      runBtn.disabled = false;
    }

    // Pre-flight effort compatibility check BEFORE clearing key / starting session
    let activePlans = selectedEfforts.length
      ? selectedEfforts.map((tier) =>
          resolveEffortMapping({
            baseModel: requestedModel,
            protocol,
            effort: tier,
            availableModels: probedModels,
          }),
        )
      : [
          resolveEffortMapping({
            baseModel: requestedModel,
            protocol,
            effort: "default",
            availableModels: probedModels,
          }),
        ];

    const unsupportedPlans = activePlans.filter((p) => !p.supported);
    const supportedPlans = activePlans.filter((p) => p.supported);
    if (unsupportedPlans.length) {
      runBtn.disabled = true;
      const allUnsupported = supportedPlans.length === 0;
      const choice = await askInlineConfirm(liveBox, {
        title: allUnsupported
          ? "所选思考档位当前模型无原生支持"
          : "部分思考档位当前模型无原生支持",
        bodyHtml: `
          <p>目标模型 <code>${esc(requestedModel)}</code>（协议 <code>${esc(protocol)}</code>）不支持以下勾选档位：</p>
          ${unsupportedPlans.map((p) => `<p>• <b>${esc(p.effort)}</b>：${esc(p.note)}</p>`).join("")}
          <p>请确认是否改走<strong>默认无分级兜底测试</strong>（不附加档位参数）${allUnsupported ? "" : "，或跳过不支持的档位"}：</p>
        `,
        choices: allUnsupported
          ? [
              { label: "确认改走默认无分级兜底", value: "fallback_default", primary: true },
              { label: "取消并修改配置", value: "cancel" },
            ]
          : [
              {
                label: `跳过不支持档位，仅测 ${supportedPlans.map((p) => p.effort).join(" / ")}`,
                value: "skip_unsupported",
                primary: true,
              },
              { label: "全部改走默认无分级兜底", value: "fallback_default" },
              { label: "取消并修改配置", value: "cancel" },
            ],
      });
      if (choice === "cancel") {
        key = "";
        runBtn.disabled = false;
        liveBox.classList.add("hidden");
        liveBox.innerHTML = "";
        return;
      }
      if (choice === "fallback_default") {
        activePlans = [
          resolveEffortMapping({
            baseModel: requestedModel,
            protocol,
            effort: "default",
            availableModels: probedModels,
          }),
        ];
      } else if (choice === "skip_unsupported") {
        activePlans = supportedPlans;
      }
    }

    // Immediately clear API key from DOM input BEFORE any network request!
    f.elements.api_key.value = "";

    const abortCtrl = new AbortController();
    activeSelfTestAbort = abortCtrl;
    runBtn.disabled = true;
    abortBtn.classList.remove("hidden");
    liveBox.classList.remove("hidden");
    abortBtn.onclick = () => abortCtrl.abort();

    let session = null;
    const completedTierRuns = [];
    const startedAt = Math.floor(Date.now() / 1000);

    const renderProgress = (doneCount, totalCount, statusText, currentTierSubs, tierLabel) => {
      const pctDone = totalCount ? Math.round((doneCount / totalCount) * 100) : 0;
      const rows = currentTierSubs || [];
      liveBox.innerHTML = `
        <div class="bar"><b>${esc(statusText)}</b><span class="push"></span><span class="sub">${doneCount} / ${totalCount}</span></div>
        <div class="st-progress"><div style="width:${pctDone}%"></div></div>
        ${
          completedTierRuns.length
            ? `<div class="bar" style="margin:6px 0;gap:6px;flex-wrap:wrap">
                <span class="sub">已完成档位：</span>
                ${completedTierRuns.map((tr) => `<span class="pill-sm ok">${esc(tr.effort)} (${tr.submissions.length}题)</span>`).join("")}
              </div>`
            : ""
        }
        ${
          rows.length
            ? `<div class="scroll"><table>
                <thead><tr><th>档位</th><th>题目 ID</th><th>数据集</th><th>结束原因 / 状态</th><th>TTFT</th><th>总延迟</th><th>Token</th><th>返回模型</th></tr></thead>
                <tbody>${rows
                  .map(
                    (s) => `<tr>
                      <td><span class="pill-sm info">${esc(tierLabel || "default")}</span></td>
                      <td class="mono">${esc(s.sample_id)}</td>
                      <td>${esc(s.dataset)}</td>
                      <td><span class="pill-sm ${s.error ? "err" : ["stop", "end_turn"].includes(s.finish_reason) ? "info" : "warn"}">${esc(s.error ? "失败 · " + s.error : s.finish_reason || "abnormal")}</span></td>
                      <td>${s.ttft_ms != null ? s.ttft_ms + "ms" : "—"}</td>
                      <td>${s.latency_ms != null ? s.latency_ms + "ms" : "—"}</td>
                      <td>${s.total ?? (s.input != null && s.output != null ? s.input + s.output : "—")}</td>
                      <td class="mono">${esc(s.reported_model || "—")}</td>
                    </tr>`,
                  )
                  .join("")}</tbody>
              </table></div>`
            : ""
        }
      `;
    };

    try {
      const startEfforts = activePlans
        .map((p) => p.effort)
        .filter((eff) => eff !== "default");
      const totalInitialWork = count * activePlans.length;
      renderProgress(
        0,
        totalInitialWork,
        startEfforts.length > 1
          ? `① 正在向后端抽取 1 套共享题库（供 ${startEfforts.join(" / ")} 同题对比，不下发答案）…`
          : "① 正在向后端请求随机抽题（不下发标准答案）…",
        [],
        activePlans[0]?.effort || "default",
      );
      session = await call("quiz/start", {
        ...(officialMode
          ? { as_official: true, subscription_label: stationName }
          : { station_id: stationId }),
        station_name: stationName,
        base_url: baseUrl,
        protocol,
        edition: targetEdition,
        model: requestedModel,
        count,
        ...(startEfforts.length ? { efforts: startEfforts } : {}),
      });

      const qs = session.questions || [];
      const queue = [...activePlans];
      let qiIdx = 0;

      while (qiIdx < queue.length) {
        if (abortCtrl.signal.aborted) break;
        let plan = queue[qiIdx];
        let tierSubs = [];
        let tierStart = Math.floor(Date.now() / 1000);
        let skipTier = false;
        let restartAsDefault = false;

        const runTier = async () => {
          const tierMaxTokens = Math.min(
            32768,
            Math.max(maxTokens, plan.minMaxTokens || maxTokens),
          );
          const totalWork = qs.length * queue.length;
          const completedOffset = completedTierRuns.length * qs.length;
          const deadlineMin = session.deadline_sec
            ? Math.round(session.deadline_sec / 60)
            : 10;
          const merkleTag = session.merkle_root
            ? ` · Merkle #${session.merkle_root.slice(0, 10)}`
            : "";
          const tierTag =
            plan.effort === "default"
              ? "默认无分级"
              : `${plan.effort} 档（${plan.note}）`;

          for (let i = 0; i < qs.length; i++) {
            if (abortCtrl.signal.aborted) {
              tierSubs.push({
                sample_id: qs[i].sample_id,
                dataset: qs[i].dataset,
                error: "aborted",
              });
              continue;
            }
            renderProgress(
              completedOffset + i,
              totalWork,
              `② [${tierTag}] 第 ${i + 1}/${qs.length} 题${qs[i].turns ? ` · ${qs[i].turns.length}轮拆分` : ""} · 限时 ${deadlineMin} 分钟${merkleTag}`,
              tierSubs,
              plan.effort,
            );
            const sub = await runBlindQuestion({
              baseUrl: session.base_url,
              protocol: session.protocol,
              modelName: plan.requestModel || session.model,
              bodyPatch: plan.bodyPatch || {},
              apiKey: key,
              question: qs[i],
              maxTokens: tierMaxTokens,
              timeoutSec,
              stream,
              signal: abortCtrl.signal,
            });

            // Runtime HTTP 400 fallback prompt on first question of a tiered run
            if (
              i === 0 &&
              plan.effort !== "default" &&
              sub.http_status === 400 &&
              !abortCtrl.signal.aborted
            ) {
              const hasDefaultAlready =
                completedTierRuns.some((r) => r.effort === "default") ||
                queue.slice(qiIdx + 1).some((p) => p.effort === "default");
              const hasRemaining = qiIdx + 1 < queue.length;
              const choices = [];
              if (!hasDefaultAlready) {
                choices.push({
                  label: "改走默认无分级兜底测试",
                  value: "fallback_default",
                  primary: true,
                });
              }
              if (hasRemaining) {
                choices.push({
                  label: `跳过 ${plan.effort} 档，继续其余档位`,
                  value: "skip_tier",
                  primary: hasDefaultAlready,
                });
              }
              choices.push({ label: "中止本次测试", value: "abort", danger: true });

              const decision = await askInlineConfirm(liveBox, {
                title: `目标接口拒绝了 ${plan.effort} 档参数（HTTP 400）`,
                bodyHtml: `
                  <p>当前映射方式：<code>${esc(plan.note)}</code>（请求模型 <code>${esc(plan.requestModel || session.model)}</code>）</p>
                  ${sub.error_detail ? `<p class="mono" style="font-size:11.5px;word-break:break-all">接口返回：${esc(sub.error_detail)}</p>` : ""}
                  <p>该模型或中转站可能不支持此分档参数，请选择是否改走<strong>默认无分级兜底</strong>：</p>
                `,
                choices,
              });
              if (decision === "fallback_default") {
                restartAsDefault = true;
                return;
              }
              if (decision === "skip_tier") {
                skipTier = true;
                return;
              }
              abortCtrl.abort();
              skipTier = true;
              return;
            }

            tierSubs.push(sub);
            renderProgress(
              completedOffset + i + 1,
              totalWork,
              `[${tierTag}] 已完成 ${i + 1}/${qs.length} 题`,
              tierSubs,
              plan.effort,
            );
          }
        };

        await runTier();
        if (restartAsDefault) {
          plan = resolveEffortMapping({
            baseModel: requestedModel,
            protocol,
            effort: "default",
            availableModels: probedModels,
          });
          queue[qiIdx] = plan;
          tierSubs = [];
          tierStart = Math.floor(Date.now() / 1000);
          skipTier = false;
          restartAsDefault = false;
          await runTier();
        }

        if (!skipTier && tierSubs.length) {
          completedTierRuns.push({
            effort: plan.effort,
            mapping_mode: plan.mode,
            request_model: plan.requestModel || session.model,
            started_at: tierStart,
            ended_at: Math.max(tierStart, Math.floor(Date.now() / 1000)),
            submissions: tierSubs,
          });
        }
        qiIdx++;
      }
    } catch (err) {
      key = "";
      activeSelfTestAbort = null;
      runBtn.disabled = false;
      abortBtn.classList.add("hidden");
      msg.textContent = err.message;
      return;
    } finally {
      // Wipe API key from memory immediately!
      key = "";
      activeSelfTestAbort = null;
      runBtn.disabled = false;
      abortBtn.classList.add("hidden");
    }

    if (!completedTierRuns.length) {
      liveBox.innerHTML = `<div class="pop-item">测试已中止或所有档位均已跳过，未向后端提交成绩（API Key 已清除）。</div>`;
      return;
    }

    // Step 3: Submit to backend blind grading (NEVER includes API key or transient error_detail)
    const endedAt = Math.max(startedAt, Math.floor(Date.now() / 1000));
    const totalDone = completedTierRuns.reduce((a, r) => a + r.submissions.length, 0);
    renderProgress(
      totalDone,
      totalDone,
      publishOfficial
        ? `③ API Key 已清除，正在后端盲评 ${completedTierRuns.length} 组结果并上报官方基准…`
        : `③ API Key 已清除，正在提交 ${completedTierRuns.length} 组同题结果进行后端盲评…`,
      completedTierRuns[completedTierRuns.length - 1].submissions,
      completedTierRuns[completedTierRuns.length - 1].effort,
    );

    const stripSub = ({ dataset, http_status, error_detail, ...rest }) => rest;
    const adminTargetExtra =
      isAdminUser && rawTargetModel ? { target_model: rawTargetModel } : {};
    const officialExtra = publishOfficial
      ? {
          publish_official: true,
          subscription_label: stationName,
          edition: targetEdition,
          target_model: targetModel,
        }
      : adminTargetExtra;

    let gradedRes;
    try {
      const payload =
        completedTierRuns.length > 1
          ? {
              session_id: session.session_id,
              started_at: startedAt,
              ended_at: endedAt,
              ...officialExtra,
              tier_runs: completedTierRuns.map((tr) => ({
                effort: tr.effort,
                mapping_mode: tr.mapping_mode,
                request_model: tr.request_model,
                started_at: tr.started_at,
                ended_at: tr.ended_at,
                submissions: tr.submissions.map(stripSub),
              })),
            }
          : {
              session_id: session.session_id,
              started_at: completedTierRuns[0].started_at,
              ended_at: completedTierRuns[0].ended_at,
              effort: completedTierRuns[0].effort,
              mapping_mode: completedTierRuns[0].mapping_mode,
              ...officialExtra,
              submissions: completedTierRuns[0].submissions.map(stripSub),
            };
      gradedRes = await call("quiz/submit", payload);
    } catch (err) {
      completedTierRuns.length = 0;
      msg.textContent = `盲评提交失败：${err.message}`;
      return;
    } finally {
      // Drop all transient response_text from browser memory as well
      completedTierRuns.length = 0;
    }

    const resultList =
      Array.isArray(gradedRes.results) && gradedRes.results.length
        ? gradedRes.results.map((x) => x.record || x)
        : [gradedRes.record];
    const rec = resultList[0];

    if (gradedRes.quota && currentUser) {
      currentUser = { ...currentUser, ...gradedRes.quota };
      syncAuthBtn();
    }
    if (gradedRes.published_official) {
      await load();
    }
    for (const item of resultList) {
      saveLocalSelfTest(item);
    }
    renderSelfTestHistory();

    const hasCorsFail = resultList.some((r) =>
      (r.attempts || []).some((a) => a.error === "cors"),
    );
    const tierSuspect = Boolean(gradedRes.tier_comparison?.tier_no_scaling_suspect);

    if (resultList.length > 1) {
      const avgOut = (r) => {
        const vals = (r.attempts || [])
          .map((a) => a.output)
          .filter((v) => typeof v === "number" && v > 0);
        return vals.length
          ? Math.round(vals.reduce((a, b) => a + b, 0) / vals.length)
          : null;
      };
      liveBox.innerHTML = `
        <div class="st-security-banner" style="margin-top:12px">
          ${
            gradedRes.published_official
              ? `✓ 同题多档盲评完成并已直接上报为<strong>官方基准数据</strong>（共 ${resultList.length} 档）！API Key 与回复正文均已彻底清除，主榜官方差值与趋势图已实时刷新。`
              : `✓ 同题多档盲评完成（共 ${resultList.length} 档，复用同一会话 <code>${esc(session.session_id)}</code>）！API Key 与回复正文均已彻底清除，已进入<strong>管理员待审核队列（pending）</strong>。`
          }
        </div>
        ${
          tierSuspect
            ? `<div class="pop-item" style="border-color:var(--amber)"><b>⚠ 疑似档位未生效 / 静默降档提醒：</b>跨档对比中，高档位与低档位的平均输出 Token（比值 ${gradedRes.tier_comparison.out_ratio ?? "—"}）与延迟（比值 ${gradedRes.tier_comparison.latency_ratio ?? "—"}）几乎无增长，中转站可能忽略了思考档位参数。</div>`
            : ""
        }
        ${
          hasCorsFail
            ? `<div class="pop-item" style="border-color:var(--amber)"><b>未开启 CORS 跨域提示：</b>目标中转站未返回 <code>Access-Control-Allow-Origin</code> 响应头，浏览器阻止了前端直连请求。</div>`
            : ""
        }
        <h3 style="margin:12px 0 6px;font-size:14px">同题多档盲评对比（共享 ${rec.samples_total} 题）</h3>
        <div class="scroll"><table>
          <thead><tr><th>档位 / 模型名</th><th>盲评得分</th><th>通过</th><th>平均 TTFT</th><th>平均延迟</th><th>均题输出 Token</th><th>截断+异常 / 失败</th></tr></thead>
          <tbody>${resultList
            .map((r) => {
              const ao = avgOut(r);
              return `<tr>
                <td class="mono"><span class="pill-sm info">${esc(r.effort || "default")}</span> ${esc(r.requested_model)}</td>
                <td><b>${Number(r.score).toFixed(2)}</b></td>
                <td>${r.samples_passed} / ${r.samples_total}</td>
                <td>${r.avg_ttft_ms != null ? r.avg_ttft_ms + "ms" : "—"}</td>
                <td>${r.avg_latency_ms != null ? r.avg_latency_ms + "ms" : "—"}</td>
                <td>${ao != null ? ao : "—"}</td>
                <td>${r.truncations + r.anomalies} / ${r.failures}</td>
              </tr>`;
            })
            .join("")}</tbody>
        </table></div>
        ${resultList
          .map(
            (r) => `<details style="margin-top:8px">
              <summary>展开 ${esc(r.effort || "default")} 档明细（${esc(r.requested_model)} · ${Number(r.score).toFixed(1)} 分）</summary>
              <div class="scroll"><table>
                <thead><tr><th>题目 ID</th><th>数据集</th><th>状态</th><th>得分</th><th>TTFT</th><th>总延迟</th><th>Token</th></tr></thead>
                <tbody>${(r.attempts || [])
                  .map(
                    (a) => `<tr>
                      <td class="mono">${esc(a.sample)}</td>
                      <td>${esc(a.dataset || "—")}</td>
                      <td><span class="pill-sm ${a.outcome === "ok" ? "ok" : a.outcome === "failed" ? "err" : "warn"}">${esc(a.outcome)}${a.error ? " · " + esc(a.error) : ""}</span></td>
                      <td>${a.score != null ? a.score : "0"}</td>
                      <td>${a.ttft_ms != null ? a.ttft_ms + "ms" : "—"}</td>
                      <td>${a.latency_ms != null ? a.latency_ms + "ms" : "—"}</td>
                      <td>${a.total ?? (a.input != null && a.output != null ? a.input + a.output : "—")}</td>
                    </tr>`,
                  )
                  .join("")}</tbody>
              </table></div>
            </details>`,
          )
          .join("")}
        <details style="margin-top:10px">
          <summary>查看已落库的脱敏 JSON（核对不含 API Key、题目与响应原文）</summary>
          <pre class="json-box">${esc(JSON.stringify(resultList, null, 2))}</pre>
        </details>
      `;
      return;
    }

    const baseReqModel = parseModelEffort(rec.requested_model).base;
    const modelMismatch =
      rec.reported_model &&
      !rec.reported_model.toLowerCase().includes(baseReqModel.toLowerCase());

    liveBox.innerHTML = `
      <div class="st-security-banner" style="margin-top:12px">
        ${
          gradedRes.published_official
            ? `✓ 盲评完成并已直接上报为<strong>官方基准数据</strong>！API Key 与回复正文均已彻底清除。已写入 <code>${esc(gradedRes.official.edition)} / ${esc(gradedRes.official.model)}</code>（标签：<b>${esc(gradedRes.official.subscription_label)}</b>，得分 <b>${Number(gradedRes.official.score).toFixed(2)}</b>），主榜官方差值与趋势图已实时刷新。`
            : `✓ 盲评完成！API Key 与回复正文均已彻底清除。本记录（会话 <code>${esc(rec.session_id)}</code>${rec.effort && rec.effort !== "default" ? ` · 档位 <b>${esc(rec.effort)}</b>` : " · 默认无分级"}）已进入<strong>管理员待审核队列（pending）</strong>，审核通过前对外不可见。`
        }
      </div>
      ${
        hasCorsFail
          ? `<div class="pop-item" style="border-color:var(--amber)"><b>未开启 CORS 跨域提示：</b>目标中转站未返回 <code>Access-Control-Allow-Origin</code> 响应头，浏览器阻止了前端直连请求。请联系站长开启 CORS，或由管理员通过标准化接口导入评测结果。</div>`
          : ""
      }
      ${
        modelMismatch
          ? `<div class="pop-item" style="border-color:var(--amber)"><b>返回模型名差异提醒：</b>请求模型为 <code>${esc(rec.requested_model)}</code>，中转站实际返回 <code>${esc(rec.reported_model)}</code>，管理员审核时将重点核验。</div>`
          : ""
      }
      <div class="st-kpi-grid">
        <div class="st-kpi"><div class="k">盲评得分</div><div class="v">${Number(rec.score).toFixed(1)}</div></div>
        <div class="st-kpi"><div class="k">通过题数</div><div class="v">${rec.samples_passed} / ${rec.samples_total}</div></div>
        <div class="st-kpi"><div class="k">平均 TTFT</div><div class="v">${rec.avg_ttft_ms != null ? rec.avg_ttft_ms + "ms" : "—"}</div></div>
        <div class="st-kpi"><div class="k">平均延迟</div><div class="v">${rec.avg_latency_ms != null ? rec.avg_latency_ms + "ms" : "—"}</div></div>
        <div class="st-kpi"><div class="k">输出速度</div><div class="v">${rec.avg_tps != null ? rec.avg_tps + " t/s" : "—"}</div></div>
        <div class="st-kpi"><div class="k">截断+异常 / 失败</div><div class="v">${rec.truncations + rec.anomalies} / ${rec.failures}</div></div>
      </div>
      <div class="scroll"><table>
        <thead><tr><th>题目 ID</th><th>数据集</th><th>状态</th><th>得分</th><th>TTFT</th><th>总延迟</th><th>Token</th></tr></thead>
        <tbody>${(rec.attempts || [])
          .map(
            (a) => `<tr>
              <td class="mono">${esc(a.sample)}</td>
              <td>${esc(a.dataset || "—")}</td>
              <td><span class="pill-sm ${a.outcome === "ok" ? "ok" : a.outcome === "failed" ? "err" : "warn"}">${esc(a.outcome)}${a.error ? " · " + esc(a.error) : ""}</span></td>
              <td>${a.score != null ? a.score : "0"}</td>
              <td>${a.ttft_ms != null ? a.ttft_ms + "ms" : "—"}</td>
              <td>${a.latency_ms != null ? a.latency_ms + "ms" : "—"}</td>
              <td>${a.total ?? (a.input != null && a.output != null ? a.input + a.output : "—")}</td>
            </tr>`,
          )
          .join("")}</tbody>
      </table></div>
      <details style="margin-top:10px">
        <summary>查看已落库的脱敏 JSON（核对不含 API Key、题目与响应原文）</summary>
        <pre class="json-box">${esc(JSON.stringify(rec, null, 2))}</pre>
      </details>
    `;
  };
}

function renderSelfTestHistory() {
  const card = $("#selftest-history-card");
  const isAdminView = Boolean(currentUser?.is_admin);
  if (card) card.classList.toggle("hidden", !isAdminView);
  if (!isAdminView) return;

  const box = $("#selftest-history");
  const pager = $("#selftest-pager");
  const isLocal = stTab === "local";
  $("#clear-local-selftests").classList.toggle("hidden", !isLocal);

  let pageItems = [],
    total = 0,
    totalPages = 1,
    curPage = stPage;

  if (isLocal) {
    const allLocal = loadLocalSelfTests();
    total = allLocal.length;
    totalPages = Math.max(1, Math.ceil(total / stPageSize));
    curPage = Math.max(1, Math.min(totalPages, stPage));
    stPage = curPage;
    pageItems = allLocal.slice((curPage - 1) * stPageSize, curPage * stPageSize);
  } else {
    pageItems = communitySelfTests.items || [];
    total = communitySelfTests.total || 0;
    totalPages = communitySelfTests.total_pages || 1;
    curPage = communitySelfTests.page || 1;
  }

  if (!pageItems.length) {
    box.innerHTML = `<p class="empty">${isLocal ? "本机暂无自测提交记录 · 点击上方「启动前端自测」随机抽题并盲评" : "暂无已审核通过的公开自测记录（新提交的自测须经管理员审核后公开）"}</p>`;
    pager.innerHTML = "";
    return;
  }

  const stBadge = (s) =>
    s === "approved"
      ? '<span class="pill-sm ok">已通过</span>'
      : s === "rejected"
        ? '<span class="pill-sm err">已拒绝</span>'
        : '<span class="pill-sm warn">待审核</span>';

  box.innerHTML = `<table>
    <thead>
      <tr>
        <th>时间</th>
        <th>中转站 / 地址</th>
        <th>请求模型 → 返回模型</th>
        <th>得分</th>
        <th>TTFT / 延迟</th>
        <th>异常 / 失败</th>
        <th>状态</th>
        <th>脱敏详情</th>
      </tr>
    </thead>
    <tbody>
      ${pageItems
        .map((r, idx) => {
          const mismatch =
            r.reported_model &&
            !r.reported_model.toLowerCase().includes(parseModelEffort(r.requested_model).base.toLowerCase());
          return `<tr>
            <td>${date(r.ended_at).slice(5, 16)}${r.submitter_name ? `<small>by ${esc(r.submitter_name)}</small>` : ""}</td>
            <td><b>${esc(r.station_name)}</b><small>${esc(r.base_url)}</small></td>
            <td class="mono">${esc(r.requested_model)}${r.effort && r.effort !== "default" ? ` <span class="pill-sm info">${esc(r.effort)}</span>` : ""}${r.reported_model ? ` → <span class="${mismatch ? "rate-warn" : ""}">${esc(r.reported_model)}</span>` : ""}</td>
            <td><b>${Number(r.score).toFixed(1)}</b><small>${r.samples_passed}/${r.samples_total} 通过</small></td>
            <td>${r.avg_ttft_ms != null ? r.avg_ttft_ms + "ms" : "—"}<small>总 ${r.avg_latency_ms != null ? r.avg_latency_ms + "ms" : "—"}</small></td>
            <td>${(r.truncations || 0) + (r.anomalies || 0)} / ${r.failures || 0}</td>
            <td>${stBadge(r.status || "approved")}</td>
            <td><button type="button" class="chip-btn" data-view-st="${idx}">查看 JSON</button></td>
          </tr>`;
        })
        .join("")}
    </tbody>
  </table>`;

  renderPager(pager, {
    page: curPage,
    totalPages,
    total,
    pageSize: stPageSize,
    pageSizes: [5, 10, 20, 50],
    unit: "条",
    onPage: (p) => {
      if (isLocal) {
        stPage = p;
        renderSelfTestHistory();
      } else {
        loadSelfTests(p, stPageSize);
      }
    },
    onSize: (sz) => {
      if (isLocal) {
        stPageSize = sz;
        stPage = 1;
        renderSelfTestHistory();
      } else {
        loadSelfTests(1, sz);
      }
    },
  });

  box.onclick = (e) => {
    const btn = e.target.closest("[data-view-st]");
    if (!btn) return;
    const rec = pageItems[Number(btn.dataset.viewSt)];
    if (!rec) return;
    show(`
      <h2>脱敏自测报告 · ${esc(rec.station_name)}</h2>
      <p class="sub">仅保留非敏感指标与校验状态，不含 API Key、Prompt 或原始响应内容。</p>
      <pre class="json-box">${esc(JSON.stringify(rec, null, 2))}</pre>
    `);
  };
}

$("#selftest-tabs").onclick = (e) => {
  const btn = e.target.closest("[data-st-tab]");
  if (!btn) return;
  stTab = btn.dataset.stTab;
  stPage = 1;
  for (const b of $$("#selftest-tabs button"))
    b.classList.toggle("active", b === btn);
  if (stTab === "community") loadSelfTests(1, stPageSize);
  else renderSelfTestHistory();
};
$("#clear-local-selftests").onclick = () => {
  try {
    localStorage.removeItem(LOCAL_ST_KEY);
  } catch {}
  renderSelfTestHistory();
};

for (const id of ["#open-selftest-nav", "#hero-selftest-btn", "#open-selftest-main"]) {
  $(id).onclick = () => openSelfTest(station);
}

// --- Existing Apply & Admin Modals (100% compatible with smoke.js) ---
$("#apply").onclick = () => {
  show(
    `<h2>申请收录中转站</h2>
    <form>
      <input name="name" required placeholder="中转站名称">
      <input name="url" type="url" placeholder="https://api.example.com/v1（可选，留空表示无公开链接）">
      <input name="email" type="email" required placeholder="邮箱">
      <button type="button" id="code">发送验证码</button>
      <input required name="code" placeholder="6 位邮箱验证码">
      <small>请勿填写 API Key。审核通过后站名将公开，未填地址则显示为「无公开链接」。</small>
      <button class="dark">提交申请</button>
    </form>`,
  );
  const f = article.querySelector("form");
  $("#code").onclick = async () => {
    await call("code", { email: f.elements.email.value });
    msg.textContent = data.demo ? "验证码见本地终端" : "验证码已发送";
  };
  f.onsubmit = async (e) => {
    e.preventDefault();
    await call("apply", Object.fromEntries(new FormData(f)));
    f.reset();
    msg.textContent = "已提交，等待审核";
  };
};

function openAdminLogin(errMsg = "") {
  show(
    `<h2>评测管理</h2>
    <form>
      <input type="password" required placeholder="管理令牌（非模型 Key，登录后刷新免重填）">
      <button class="dark">进入</button>
    </form>`,
  );
  if (errMsg) msg.textContent = errMsg;
  article.querySelector("form").onsubmit = async (e) => {
    e.preventDefault();
    const entered = article.querySelector('input[type="password"]').value;
    setAdminToken(entered);
    try {
      await admin();
      const me = await call("auth/me").catch(() => ({ user: null }));
      if (me?.user) {
        currentUser = me.user;
        syncAuthBtn();
        if (currentUser.is_admin) loadSelfTests(1, stPageSize);
      }
    } catch (err) {
      setAdminToken("");
      throw err;
    }
  };
}

$("#manage").onclick = async () => {
  if (token) {
    try {
      await admin();
      return;
    } catch (err) {
      setAdminToken("");
      openAdminLogin(`已保存的管理令牌失效（${err.message}），请重新输入`);
      return;
    }
  }
  openAdminLogin();
};

async function manual() {
  show(
    `<h2>录入官方订阅实测</h2>
    <form>
      <select required>${data.suites.map((s, i) => `<option value="${i}">${esc(s.edition)} · ${esc(s.model)} · ${esc(s.suite_version)}</option>`).join("")}</select>
      <details open><summary>本次对照样本</summary><div id="ids" class="mono" style="max-height:100px;overflow:auto"></div></details>
      <input name="label" placeholder="订阅渠道名称" required maxlength="120">
      <label>开始时间 <input name="start" type="datetime-local" required></label>
      <label>结束时间 <input name="end" type="datetime-local" required></label>
      <input name="score" required type="number" min="0" max="100" step="any" placeholder="得分（0–100）">
      <label class="check-inline"><input required type="checkbox"> 已确认模型、配置与完整样本一致</label>
      <button class="dark">发布官方对照</button>
    </form>`,
  );
  const f = article.querySelector("form"),
    select = f.querySelector("select"),
    button = f.querySelector("button"),
    id = crypto.randomUUID();
  let samples;
  select.onchange = async () => {
    button.disabled = true;
    const index = select.value;
    const { edition, model } = data.suites[index];
    const ids = await call(
      "samples?" + new URLSearchParams({ edition, model }),
    );
    if (select.value !== index) return;
    samples = ids.map((s) => s.sample_id);
    $("#ids").textContent = samples.join(", ");
    button.disabled = false;
  };
  f.onsubmit = async (ev) => {
    ev.preventDefault();
    if (button.disabled) return;
    const suite = data.suites[select.value],
      v = Object.fromEntries(new FormData(f));
    await call("import", {
      type: "official",
      id,
      edition: suite.edition,
      model: suite.model,
      samples,
      label: v.label,
      start: Date.parse(v.start) / 1000,
      end: Date.parse(v.end) / 1000,
      score: Number(v.score),
    });
    await load();
    edition.value = suite.edition;
    focus = model = suite.model;
    render();
    closeModal();
  };
  await select.onchange();
}

async function admin() {
  const [list, stPageRes, runsPageRes] = await Promise.all([
    call("admin", {}),
    call("admin/selftests", {
      ...(adminStStatus ? { status: adminStStatus } : {}),
      page: adminStPage,
      page_size: adminStPageSize,
    }),
    call("admin/runs", {
      ...(adminRunsType ? { type: adminRunsType } : {}),
      page: adminRunsPage,
      page_size: adminRunsPageSize,
    }),
  ]);
  const stList = stPageRes.items || [];
  const runsList = runsPageRes.items || [];
  const oldTotal30d =
    (runsPageRes.older_than_30d_runs || 0) +
    (runsPageRes.older_than_30d_official || 0) +
    (runsPageRes.older_than_30d_selftests || 0);
  const approvedStations = list.filter((s) => s.status === "approved");
  const pendingStationsCount = list.filter((s) => s.status === "pending").length;
  const pendingCount =
    stPageRes.pending_count ?? stList.filter((r) => r.status === "pending").length;

  const renderAdmin = () => {
    const adminPresets = loadAdminPresets();
    const filteredStations = adminStationStatus
      ? list.filter((s) => s.status === adminStationStatus)
      : list;
    const stPageSizeStation = 10;
    const stationTotalPages = Math.max(
      1,
      Math.ceil(filteredStations.length / stPageSizeStation),
    );
    if (adminStationPage > stationTotalPages) adminStationPage = stationTotalPages;
    const stationSlice = filteredStations.slice(
      (adminStationPage - 1) * stPageSizeStation,
      adminStationPage * stPageSizeStation,
    );

    const tabsMeta = [
      {
        id: "selftests",
        label: "待审自测",
        badge: pendingCount > 0 ? pendingCount : stPageRes.total || 0,
        warn: pendingCount > 0,
      },
      {
        id: "stations",
        label: "中转站管理",
        badge: pendingStationsCount > 0 ? `${pendingStationsCount} 待审` : list.length,
        warn: pendingStationsCount > 0,
      },
      {
        id: "runs",
        label: "跑分记录",
        badge: runsPageRes.total || 0,
        warn: false,
      },
      {
        id: "import",
        label: "数据与题库导入",
        badge: bankInfo.total || 0,
        warn: false,
      },
      {
        id: "presets",
        label: "常用配置",
        badge: adminPresets.length,
        warn: false,
      },
    ];

    let panelHtml = "";

    if (adminTab === "selftests") {
      panelHtml = `
        <div class="bar" style="flex-wrap:wrap">
          <div>
            <h3 style="margin:0">待审核前端自测队列 <span class="pill-sm ${pendingCount ? "warn" : "ok"}">${pendingCount} 条待审</span></h3>
            <p class="sub">核验提交账号、<code>session_id</code>、公有/私有防作弊分差与模型名一致性后，可「通过并入主榜」「发布为官方基准」「仅公开自测墙」或「拒绝」。</p>
          </div>
          <div class="push"></div>
          <div class="seg-pills" id="admin-st-filter">
            <button type="button" data-ast="" class="${adminStStatus === "" ? "active" : ""}">全部</button>
            <button type="button" data-ast="pending" class="${adminStStatus === "pending" ? "active" : ""}">待审核</button>
            <button type="button" data-ast="approved" class="${adminStStatus === "approved" ? "active" : ""}">已通过</button>
            <button type="button" data-ast="rejected" class="${adminStStatus === "rejected" ? "active" : ""}">已拒绝</button>
          </div>
        </div>
        ${
          stList.length
            ? stList
                .map((r) => {
                  const mismatch =
                    r.reported_model &&
                    !r.reported_model
                      .toLowerCase()
                      .includes(parseModelEffort(r.requested_model).base.toLowerCase());
                  const stCls =
                    r.status === "approved"
                      ? "ok"
                      : r.status === "rejected"
                        ? "err"
                        : "warn";
                  const stLabel = r.promoted_task_id?.startsWith("official:")
                    ? "已发布官方基准"
                    : r.promoted_task_id
                      ? "已并入主榜"
                      : r.status === "approved"
                        ? "已公开"
                        : r.status === "rejected"
                          ? "已拒绝"
                          : "待审核";
                  const ac = r.anti_cheat || null;
                  const flags = ac?.flags || [];
                  const ps = ac?.probe_scores || {};
                  const ab = ac?.abandon_stats || null;
                  const flagPills = [];
                  if (flags.includes("suspected_lookup") || flags.includes("dynamic_drop")) {
                    flagPills.push(`<span class="pill-sm err">⚠ 疑似查表/题库记忆</span>`);
                  }
                  if (flags.includes("context_truncation_suspect")) {
                    flagPills.push(`<span class="pill-sm err">⚠ 疑似多轮上下文截断</span>`);
                  }
                  if (flags.includes("tier_no_scaling_suspect")) {
                    flagPills.push(`<span class="pill-sm warn">⚠ 疑似档位未生效/静默降档</span>`);
                  }
                  if (flags.includes("high_abandon") || r.anti_cheat_flag === "high_abandon") {
                    flagPills.push(
                      `<span class="pill-sm warn">⚠ 高弃考率 (${ab?.abandoned_24h ?? 0}/${ab?.total_24h ?? 0})</span>`,
                    );
                  }
                  if (!flagPills.length && r.anti_cheat_flag === "suspected_cheating") {
                    flagPills.push(`<span class="pill-sm err">⚠ 疑似刷题/题库记忆</span>`);
                  } else if (!flagPills.length && (r.private_total > 0 || ac)) {
                    flagPills.push(`<span class="pill-sm ok">防作弊正常</span>`);
                  }
                  return `<div class="pop-item" data-st-card="${esc(r.id)}">
                    <div class="bar">
                      <b>${esc(r.station_name)}</b>
                      ${r.effort && r.effort !== "default" ? `<span class="pill-sm info">${esc(r.effort)}</span>` : ""}
                      <span class="mono" style="color:var(--text-3)">${esc(r.base_url)}</span>
                      <span class="push"></span>
                      <span class="pill-sm ${stCls}">${stLabel}</span>
                    </div>
                    <div class="sub" style="margin-top:6px">
                      提交账号：<b>${esc(r.submitter_name || "—")}</b>${r.submitter_email ? ` (${esc(r.submitter_email)})` : ""}
                      · 会话：<span class="mono">${esc(r.session_id || "非抽题提交")}</span>
                      ${r.merkle_root ? ` · Merkle：<span class="mono">#${esc(r.merkle_root.slice(0, 12))}</span>` : ""}
                      · 批次：${esc(r.edition || "Standard 01")}
                      · 榜单模型：<span class="mono">${esc(r.requested_model)}</span>${r.session_model && r.session_model !== parseModelEffort(r.requested_model).base ? ` <span class="sub">（实发 <span class="mono">${esc(r.session_model)}</span>）</span>` : ""}${r.reported_model ? ` → <span class="mono ${mismatch ? "rate-warn" : ""}">${esc(r.reported_model)}</span>` : ""}
                    </div>
                    <div class="sub">
                      得分 <b>${Number(r.score).toFixed(2)}</b>（${r.samples_passed}/${r.samples_total} 通过）
                      ${
                        r.private_total > 0 || ac
                          ? ` · 公有 <b>${r.public_score != null ? Number(r.public_score).toFixed(1) : "—"}</b> / 私有 <b>${r.private_score != null ? Number(r.private_score).toFixed(1) : "—"}</b>${ps.permuted != null ? ` / 选项重排 <b>${Number(ps.permuted).toFixed(1)}</b>` : ""}${ps.dynamic != null ? ` / 动态&拆分 <b>${Number(ps.dynamic).toFixed(1)}</b>` : ""}${ab && ab.total_24h > 0 ? ` · 24h弃考 <b>${ab.abandoned_24h}/${ab.total_24h}</b>` : ""}`
                          : ""
                      }
                      ${flagPills.join(" ")}
                      · 截断 ${r.truncations} / 异常 ${r.anomalies} / 失败 ${r.failures}
                      · TTFT ${r.avg_ttft_ms != null ? r.avg_ttft_ms + "ms" : "—"} / 延迟 ${r.avg_latency_ms != null ? r.avg_latency_ms + "ms" : "—"}
                      · 提交于 ${date(r.created_at).slice(5, 16)}
                    </div>
                    <div class="bar" style="margin-top:8px">
                      ${
                        r.merkle_root
                          ? `<button type="button" class="chip-btn" data-merkle-verify="${esc(r.id)}">核验 Merkle Proof</button>`
                          : ""
                      }
                      ${
                        r.status === "pending"
                          ? `${
                              !r.station_id
                                ? `<select data-st-bind="${esc(r.id)}" style="padding:4px 8px;font-size:12px">
                                    <option value="">选择并榜目标已审核站点…</option>
                                    ${approvedStations.map((s) => `<option value="${s.id}">#${s.id} ${esc(s.name)}</option>`).join("")}
                                  </select>`
                                : `<span class="sub">已匹配站点 #${r.station_id}</span>`
                            }
                            <input type="text" data-st-model="${esc(r.id)}" value="${esc(r.requested_model)}" list="admin-model-datalist" style="padding:4px 8px;font-size:12px;width:190px" placeholder="对标榜单模型名" title="并榜/发布使用的榜单模型名，可在此直接修正" />
                            <button type="button" class="dark" style="padding:5px 11px;font-size:12px" data-st-act="approve_promote" data-st-id="${esc(r.id)}">通过并入主榜</button>
                            <button type="button" class="chip-btn" data-st-act="approve_official" data-st-id="${esc(r.id)}">发布为官方基准</button>
                            <button type="button" class="chip-btn" data-st-act="approve" data-st-id="${esc(r.id)}">仅公开自测墙</button>
                            <button type="button" class="chip-btn" style="color:var(--red)" data-st-act="reject" data-st-id="${esc(r.id)}">拒绝</button>`
                          : ""
                      }
                      <button type="button" class="chip-btn" style="color:var(--red)" data-st-del="${esc(r.id)}">删除记录</button>
                    </div>
                  </div>`;
                })
                .join("")
            : `<p class="empty">当前筛选下暂无前端自测记录</p>`
        }
        <div id="admin-st-pager" class="pager"></div>
        <datalist id="admin-model-datalist">
          ${models.map((m) => `<option value="${esc(m)}"></option>`).join("")}
        </datalist>
      `;
    } else if (adminTab === "stations") {
      panelHtml = `
        <div class="admin-card">
          <h3>直接添加中转站</h3>
          <p class="sub" style="margin-top:0">无需邮箱验证即可录入中转站。地址可留空，表示「无公开链接」（自测时仍可手动填写目标测试地址并绑定至该站点）。</p>
          <form id="admin-add-station-form">
            <div class="admin-inline-grid">
              <label>
                <span>中转站名称 *</span>
                <input name="name" required maxlength="120" placeholder="例如：某中转站 / 内部渠道 A" />
              </label>
              <label>
                <span>公开 API 地址（可选）</span>
                <input name="url" type="url" maxlength="120" placeholder="https://api.example.com/v1（留空=无公开链接）" />
              </label>
              <label>
                <span>初始状态</span>
                <select name="status">
                  <option value="approved" selected>直接通过 (approved)</option>
                  <option value="pending">待审核 (pending)</option>
                </select>
              </label>
              <button type="submit" class="dark">添加中转站</button>
            </div>
          </form>
        </div>

        <div class="bar" style="flex-wrap:wrap">
          <h3 style="margin:0">中转站列表 <span class="pill-sm info">共 ${filteredStations.length} 站</span></h3>
          <div class="push"></div>
          <div class="seg-pills" id="admin-station-filter">
            <button type="button" data-astat="" class="${adminStationStatus === "" ? "active" : ""}">全部 (${list.length})</button>
            <button type="button" data-astat="approved" class="${adminStationStatus === "approved" ? "active" : ""}">已通过</button>
            <button type="button" data-astat="pending" class="${adminStationStatus === "pending" ? "active" : ""}">待审核 (${pendingStationsCount})</button>
            <button type="button" data-astat="rejected" class="${adminStationStatus === "rejected" ? "active" : ""}">已拒绝</button>
          </div>
        </div>
        ${
          stationSlice.length
            ? stationSlice
                .map(
                  (r) => `<div class="admin-station-row" data-station-row="${r.id}">
                    <div class="bar" style="flex-wrap:wrap;gap:8px">
                      <span class="mono" style="color:var(--text-3)">#${r.id}</span>
                      <b>${esc(r.name)}</b>
                      ${
                        r.canonical_base_url
                          ? `<span class="mono" style="color:var(--text-2)">${esc(r.canonical_base_url)}</span>`
                          : `<span class="pill-sm">无公开链接</span>`
                      }
                      <span class="pill-sm ${r.status === "approved" ? "ok" : r.status === "rejected" ? "err" : "warn"}">${esc(r.status)}</span>
                      <span class="push"></span>
                      <button type="button" class="chip-btn" data-station-edit-toggle="${r.id}">编辑</button>
                      <button type="button" class="chip-btn" data-review="${r.id}" ${r.status === "approved" ? "disabled" : ""}>通过</button>
                      <button type="button" class="chip-btn" style="color:var(--red)" data-review="-${r.id}" ${r.status === "rejected" ? "disabled" : ""}>拒绝</button>
                    </div>
                    <div class="admin-station-edit hidden" data-station-edit-box="${r.id}">
                      <input type="text" data-edit-name="${r.id}" maxlength="120" value="${esc(r.name)}" placeholder="中转站名称" />
                      <input type="url" data-edit-url="${r.id}" maxlength="120" value="${esc(r.canonical_base_url || "")}" placeholder="https://api.example.com/v1（清空表示无公开链接）" />
                      <button type="button" class="dark" style="padding:6px 12px;font-size:12.5px" data-station-edit-save="${r.id}">保存</button>
                      <button type="button" class="chip-btn" data-station-edit-cancel="${r.id}">取消</button>
                    </div>
                  </div>`,
                )
                .join("")
            : `<p class="empty">当前筛选下暂无中转站</p>`
        }
        <div id="admin-station-pager" class="pager"></div>
      `;
    } else if (adminTab === "runs") {
      panelHtml = `
        <div class="bar" style="flex-wrap:wrap">
          <div>
            <h3 style="margin:0">跑分记录管理 <span class="pill-sm info">共 ${runsPageRes.total || 0} 条</span></h3>
            <p class="sub">前台跑分记录过多时（总计超 200 条或单模型超 20 条）自动只展示近 30 天；此处可逐条删除任意主榜/官方跑分或一键清理 30 天前旧记录。</p>
          </div>
          <div class="push"></div>
          <div class="seg-pills" id="admin-runs-filter">
            <button type="button" data-art="" class="${adminRunsType === "" ? "active" : ""}">全部</button>
            <button type="button" data-art="run" class="${adminRunsType === "run" ? "active" : ""}">中转站跑分</button>
            <button type="button" data-art="official" class="${adminRunsType === "official" ? "active" : ""}">官方基准</button>
          </div>
          <button type="button" class="chip-btn" id="admin-prune-30d" style="color:var(--red)" ${oldTotal30d ? "" : "disabled"} title="清理 30 天前的旧中转站跑分、官方基准与自测记录">清理 30 天前旧记录（${oldTotal30d}）</button>
        </div>
        ${
          runsList.length
            ? runsList
                .map(
                  (r) => `<div class="pop-item">
                    <div class="bar" style="flex-wrap:wrap;gap:6px">
                      <span class="pill-sm ${r.record_type === "official" ? "warn" : "info"}">${r.record_type === "official" ? "官方基准" : "中转站跑分"}</span>
                      <b>${esc(r.label)}</b>
                      <span class="mono" style="color:var(--text-3)">${esc(r.model)}</span>
                      <span>· <b>${Number(r.score).toFixed(2)}</b> 分</span>
                      <span class="sub">· ${esc(r.edition)} · ${date(r.ended_at).slice(0, 16)}</span>
                      <span class="push"></span>
                      <button type="button" class="chip-btn" style="color:var(--red)" data-del-run-type="${esc(r.record_type)}" data-del-run-id="${esc(String(r.id))}">删除</button>
                    </div>
                  </div>`,
                )
                .join("")
            : `<p class="empty">当前筛选下暂无已公开的跑分记录</p>`
        }
        <div id="admin-runs-pager" class="pager"></div>
      `;
    } else if (adminTab === "import") {
      panelHtml = `
        <div class="admin-card">
          <h3>导入数据与题库 JSON</h3>
          <p class="sub" style="margin-top:0">当前线上题库：公开 <b>${bankInfo.total || 0}</b> 题${bankInfo.private_count ? ` · 私有防作弊 <b>${bankInfo.private_count}</b> 题（绝不对外公开）` : ""}。支持导入套件、官方订阅、站点评测、公开题库或私有题库 JSON（<code>type: "question_bank"</code>，按 <code>sha256</code> 自动去重）。请勿上传密钥。</p>
          <form id="admin-import-form">
            <input type="file" accept=".json" required>
            <label class="check-inline" style="margin:6px 0">
              <input type="checkbox" id="admin-import-replace">
              <span>导入题库时替换旧题（仅清空同可见性 <code>public</code> 或 <code>private</code> 旧题，不影响历史成绩与榜单）</span>
            </label>
            <div>
              <button class="dark">确认导入</button>
            </div>
          </form>
        </div>
      `;
    } else if (adminTab === "presets") {
      panelHtml = `
        <div class="bar" style="flex-wrap:wrap">
          <div>
            <h3 style="margin:0">常用评测配置 <span class="pill-sm info">${adminPresets.length} 条 · 仅存本机 Cookie</span></h3>
            <p class="sub">保存常用测试参数与 API Key 到本机 Cookie（仅存当前浏览器，绝不发往后端；通用不区分官方/中转站），点击「复制并重跑」自动填表。</p>
          </div>
          <div class="push"></div>
          <button type="button" class="chip-btn" id="admin-preset-import-toggle">粘贴导入配置</button>
          ${adminPresets.length ? `<button type="button" class="chip-btn" id="admin-preset-clear" style="color:var(--red)">清空本机配置</button>` : ""}
        </div>
        <div id="admin-preset-import-box" class="pop-item hidden">
          <textarea id="admin-preset-json" rows="3" style="width:100%;font-family:monospace;font-size:12px" placeholder='粘贴已复制的配置 JSON（单条对象或数组）'></textarea>
          <div class="bar" style="margin-top:6px">
            <button type="button" class="dark" style="padding:5px 11px;font-size:12px" id="admin-preset-import-save">保存到本机 Cookie</button>
            <button type="button" class="chip-btn" id="admin-preset-import-run">直接填入并重跑</button>
          </div>
        </div>
        ${
          adminPresets.length
            ? adminPresets
                .map(
                  (p) => `<div class="pop-item">
                    <div class="bar" style="flex-wrap:wrap;gap:6px">
                      <b>${esc(p.name)}</b>
                      <span class="mono" style="color:var(--text-3)">${esc(p.requested_model)}</span>
                      ${p.api_key ? `<span class="pill-sm ok">Key ${esc(maskKeyPreview(p.api_key))}</span>` : `<span class="pill-sm warn">未存 Key</span>`}
                      <span class="push"></span>
                      <button type="button" class="dark" style="padding:4px 10px;font-size:12px" data-preset-run="${esc(p.id)}">复制并重跑</button>
                      <button type="button" class="chip-btn" data-preset-copy="${esc(p.id)}">复制配置</button>
                      <button type="button" class="chip-btn" style="color:var(--red)" data-preset-del="${esc(p.id)}">删除</button>
                    </div>
                    <div class="sub" style="margin-top:4px">
                      <span class="mono">${esc(p.base_url)}</span> · ${esc(p.protocol)} · ${p.count} 题 · ${p.efforts?.length ? `档位 ${esc(p.efforts.join("/"))}` : "默认无分级"} · max_tokens ${p.max_tokens} · 超时 ${p.timeout}s · 批次 ${esc(p.edition)}${p.target_model && p.target_model !== p.requested_model ? ` · 对标 ${esc(p.target_model)}` : ""}
                    </div>
                  </div>`,
                )
                .join("")
            : `<p class="empty">暂无保存配置；可在「自测上报官方数据」或「前端自测」窗口点击「保存配置到 Cookie」，也可点击上方「粘贴导入配置」。</p>`
        }
      `;
    }

    show(`
      <div class="admin-header">
        <h2>评测管理中心</h2>
        <div class="admin-header-actions">
          <button type="button" id="admin-official-selftest" class="dark">自测上报官方数据</button>
          <button type="button" id="manual" class="chip-btn" ${data.suites.length ? "" : "disabled"}>手动录入官方实测</button>
          <button type="button" id="admin-logout-inline" class="chip-btn" style="color:var(--red)">退出管理</button>
        </div>
      </div>
      <div class="admin-tabs" id="admin-tabs" role="tablist">
        ${tabsMeta
          .map(
            (t) => `<button type="button" role="tab" aria-selected="${adminTab === t.id}" class="admin-tab-btn ${adminTab === t.id ? "active" : ""}" data-admin-tab="${t.id}">
              <span>${esc(t.label)}</span>
              <span class="admin-tab-badge ${t.warn ? "warn" : ""}">${esc(String(t.badge))}</span>
            </button>`,
          )
          .join("")}
      </div>
      <div class="admin-panel">${panelHtml}</div>
    `);

    // Header actions
    $("#manual").onclick = manual;
    $("#admin-official-selftest").onclick = () =>
      openSelfTest(null, { officialMode: true });
    $("#admin-logout-inline").onclick = async () => {
      setAdminToken("");
      await load();
      closeModal();
    };
    $("#admin-tabs").onclick = (e) => {
      const btn = e.target.closest("[data-admin-tab]");
      if (!btn || btn.dataset.adminTab === adminTab) return;
      adminTab = btn.dataset.adminTab;
      renderAdmin();
    };

    // Tab 1: Self-tests queue bindings
    if (adminTab === "selftests") {
      $("#admin-st-filter").onclick = (e) => {
        const b = e.target.closest("[data-ast]");
        if (!b) return;
        adminStStatus = b.dataset.ast;
        adminStPage = 1;
        admin();
      };
      renderPager($("#admin-st-pager"), {
        page: stPageRes.page || 1,
        totalPages: stPageRes.total_pages || 1,
        total: stPageRes.total || 0,
        pageSize: adminStPageSize,
        pageSizes: [6, 10, 20],
        unit: "条",
        onPage: (p) => {
          adminStPage = p;
          admin();
        },
        onSize: (sz) => {
          adminStPageSize = sz;
          adminStPage = 1;
          admin();
        },
      });
      for (const btn of article.querySelectorAll("[data-merkle-verify]")) {
        btn.onclick = async () => {
          const proofRes = await call("admin/merkle-proof", {
            id: btn.dataset.merkleVerify,
            slot_index: 0,
          });
          msg.textContent = proofRes.verified
            ? `✓ Merkle Proof 校验通过！结果根 #${proofRes.result_merkle_root.slice(0, 14)}（共 ${proofRes.total_leaves} 叶，路径深度 ${proofRes.proof.length}）`
            : "⚠ Merkle Proof 校验失败";
        };
      }
      for (const btn of article.querySelectorAll("[data-st-act]")) {
        btn.onclick = async () => {
          const id = btn.dataset.stId;
          const action = btn.dataset.stAct;
          const sel = article.querySelector(`[data-st-bind="${CSS.escape(id)}"]`);
          const station_id = sel && sel.value ? Number(sel.value) : undefined;
          const modInp = article.querySelector(`[data-st-model="${CSS.escape(id)}"]`);
          const overrideModel = modInp ? modInp.value.trim() : "";
          await call("admin/selftests/review", {
            id,
            action,
            station_id,
            ...(overrideModel ? { model: overrideModel } : {}),
          });
          await load();
          await admin();
          msg.textContent =
            action === "approve_promote"
              ? "已审核通过并直接并入主排行榜"
              : action === "approve_official"
                ? "已审核通过并发布为官方基准对照数据"
                : action === "approve"
                  ? "已审核通过并公开至自测墙"
                  : "已拒绝并归档";
        };
      }
      for (const btn of article.querySelectorAll("[data-st-del]")) {
        btn.onclick = async () => {
          const stId = btn.dataset.stDel;
          if (!confirm(`确认删除该条自测记录（${stId}）？如已并入主榜或官方基准也将同步移除。`)) {
            return;
          }
          await call("admin/runs/delete", { type: "selftest", id: stId, cascade: true });
          await load();
          await admin();
          msg.textContent = "已删除该条自测记录";
        };
      }
    }

    // Tab 2: Stations management bindings
    if (adminTab === "stations") {
      $("#admin-add-station-form").onsubmit = async (e) => {
        e.preventDefault();
        const fd = new FormData(e.target);
        const name = String(fd.get("name") || "").trim();
        const url = String(fd.get("url") || "").trim();
        const status = String(fd.get("status") || "approved");
        const res = await call("admin/stations", { name, url, status });
        await load();
        await admin();
        msg.textContent = `已添加中转站 #${res.station.id}「${res.station.name}」${res.station.canonical_base_url ? `（${res.station.canonical_base_url}）` : "（无公开链接）"}`;
      };
      $("#admin-station-filter").onclick = (e) => {
        const b = e.target.closest("[data-astat]");
        if (!b) return;
        adminStationStatus = b.dataset.astat;
        adminStationPage = 1;
        renderAdmin();
      };
      renderPager($("#admin-station-pager"), {
        page: adminStationPage,
        totalPages: stationTotalPages,
        total: filteredStations.length,
        pageSize: stPageSizeStation,
        unit: "站",
        onPage: (p) => {
          adminStationPage = p;
          renderAdmin();
        },
      });
      for (const btn of article.querySelectorAll("[data-review]")) {
        btn.onclick = async () => {
          const id = +btn.dataset.review;
          await call("review", {
            id: Math.abs(id),
            status: id > 0 ? "approved" : "rejected",
          });
          await load();
          await admin();
          msg.textContent = id > 0 ? `已审核通过站点 #${id}` : `已拒绝站点 #${Math.abs(id)}`;
        };
      }
      for (const btn of article.querySelectorAll("[data-station-edit-toggle]")) {
        btn.onclick = () => {
          const sid = btn.dataset.stationEditToggle;
          const box = article.querySelector(`[data-station-edit-box="${CSS.escape(sid)}"]`);
          if (box) box.classList.toggle("hidden");
        };
      }
      for (const btn of article.querySelectorAll("[data-station-edit-cancel]")) {
        btn.onclick = () => {
          const sid = btn.dataset.stationEditCancel;
          const box = article.querySelector(`[data-station-edit-box="${CSS.escape(sid)}"]`);
          if (box) box.classList.add("hidden");
        };
      }
      for (const btn of article.querySelectorAll("[data-station-edit-save]")) {
        btn.onclick = async () => {
          const sid = Number(btn.dataset.stationEditSave);
          const nameInp = article.querySelector(`[data-edit-name="${sid}"]`);
          const urlInp = article.querySelector(`[data-edit-url="${sid}"]`);
          const res = await call("admin/stations/update", {
            id: sid,
            name: String(nameInp?.value || "").trim(),
            url: String(urlInp?.value || "").trim(),
          });
          await load();
          await admin();
          msg.textContent = `已更新站点 #${sid}「${res.station.name}」${res.station.canonical_base_url ? `（${res.station.canonical_base_url}）` : "（无公开链接）"}`;
        };
      }
    }

    // Tab 3: Runs management bindings
    if (adminTab === "runs") {
      $("#admin-runs-filter").onclick = (e) => {
        const b = e.target.closest("[data-art]");
        if (!b) return;
        adminRunsType = b.dataset.art;
        adminRunsPage = 1;
        admin();
      };
      renderPager($("#admin-runs-pager"), {
        page: runsPageRes.page || 1,
        totalPages: runsPageRes.total_pages || 1,
        total: runsPageRes.total || 0,
        pageSize: adminRunsPageSize,
        pageSizes: [8, 15, 30],
        unit: "条",
        onPage: (p) => {
          adminRunsPage = p;
          admin();
        },
        onSize: (sz) => {
          adminRunsPageSize = sz;
          adminRunsPage = 1;
          admin();
        },
      });
      $("#admin-prune-30d").onclick = async () => {
        if (
          !confirm(
            `确认永久删除全部 30 天前的旧跑分记录（共 ${oldTotal30d} 条：跑分 ${runsPageRes.older_than_30d_runs || 0}、官方基准 ${runsPageRes.older_than_30d_official || 0}、自测 ${runsPageRes.older_than_30d_selftests || 0}）？此操作不可撤销。`,
          )
        ) {
          return;
        }
        const res = await call("admin/runs/delete", {
          type: "older_than",
          days: 30,
          include_official: true,
          include_selftests: true,
        });
        await load();
        await admin();
        msg.textContent = `已清理 30 天前旧记录：中转站跑分 ${res.deleted_runs} 条、官方基准 ${res.deleted_official} 条、自测 ${res.deleted_selftests} 条`;
      };
      for (const btn of article.querySelectorAll("[data-del-run-id]")) {
        btn.onclick = async () => {
          const rType = btn.dataset.delRunType;
          const rId = btn.dataset.delRunId;
          if (
            !confirm(
              `确认永久删除该条${rType === "official" ? "官方基准" : "中转站跑分"}记录（ID: ${rId}）？`,
            )
          ) {
            return;
          }
          await call("admin/runs/delete", {
            type: rType,
            ...(rType === "run" ? { task_id: rId } : { id: Number(rId) }),
          });
          await load();
          await admin();
          msg.textContent = "已删除该条跑分记录并刷新榜单";
        };
      }
    }

    // Tab 4: JSON import bindings
    if (adminTab === "import") {
      $("#admin-import-form").onsubmit = async (e) => {
        e.preventDefault();
        const payload = JSON.parse(
          await e.target.querySelector('input[type="file"]').files[0].text(),
        );
        const replaceChecked = Boolean($("#admin-import-replace")?.checked);
        if (payload?.type === "question_bank" && replaceChecked) {
          payload.replace = true;
        }
        const res = await call("import", payload);
        await load();
        await admin();
        msg.textContent =
          payload?.type === "question_bank"
            ? res?.replaced
              ? `题库已替换（${res.visibility}）：清空旧题 ${res.deleted_old} 道，导入新题 ${res.imported} 道（去重跳过 ${res.skipped_duplicates} 道）`
              : `题库已增量导入（${res.visibility}）：新增 ${res.imported} 道（去重跳过 ${res.skipped_duplicates} 道）`
            : "发布成功";
      };
    }

    // Tab 5: Cookie presets bindings
    if (adminTab === "presets") {
      $("#admin-preset-import-toggle").onclick = () =>
        $("#admin-preset-import-box").classList.toggle("hidden");
      if ($("#admin-preset-clear")) {
        $("#admin-preset-clear").onclick = async () => {
          saveAdminPresets([]);
          renderAdmin();
          msg.textContent = "已清空本机 Cookie 中的全部测试配置";
        };
      }
      $("#admin-preset-import-save").onclick = async () => {
        const raw = $("#admin-preset-json").value.trim();
        if (!raw) return (msg.textContent = "请先粘贴配置 JSON");
        const parsed = JSON.parse(raw);
        const items = Array.isArray(parsed) ? parsed : [parsed];
        let lastCount = 0;
        for (const it of items) {
          if (!it.base_url || !it.requested_model)
            throw Error("配置缺少 base_url 或 requested_model");
          lastCount = upsertAdminPreset(it).count;
        }
        renderAdmin();
        msg.textContent = `已导入 ${items.length} 条配置到本机 Cookie（当前共 ${lastCount} 条）`;
      };
      $("#admin-preset-import-run").onclick = () => {
        const raw = $("#admin-preset-json").value.trim();
        if (!raw) return (msg.textContent = "请先粘贴配置 JSON");
        const parsed = JSON.parse(raw);
        const item = sanitizeAdminPreset(Array.isArray(parsed) ? parsed[0] : parsed);
        if (!item.base_url || !item.requested_model)
          throw Error("配置缺少 base_url 或 requested_model");
        openSelfTest(item.station_id, { officialMode: false, preset: item });
        msg.textContent = item.api_key
          ? "已载入配置（含 API Key，可手动修改；顶部可自由切换中转站/官方模式）"
          : "已载入配置，填入 API Key 即可重跑";
      };
      for (const btn of article.querySelectorAll("[data-preset-run]")) {
        btn.onclick = () => {
          const p = loadAdminPresets().find((x) => x.id === btn.dataset.presetRun);
          if (!p) return;
          openSelfTest(p.station_id, { officialMode: false, preset: p });
          msg.textContent = p.api_key
            ? `已载入配置「${p.name}」（已回填 API Key，顶部可自由切换中转站/官方模式）`
            : `已复制配置「${p.name}」到测试表单，填入 API Key 即可重跑`;
        };
      }
      for (const btn of article.querySelectorAll("[data-preset-copy]")) {
        btn.onclick = async () => {
          const p = loadAdminPresets().find((x) => x.id === btn.dataset.presetCopy);
          if (!p) return;
          const { api_key, ...sanitized } = p;
          await copyText(JSON.stringify(sanitized, null, 2));
          msg.textContent = `已复制配置「${p.name}」的通用脱敏 JSON（不含 API Key）`;
        };
      }
      for (const btn of article.querySelectorAll("[data-preset-del]")) {
        btn.onclick = () => {
          const rest = loadAdminPresets().filter((x) => x.id !== btn.dataset.presetDel);
          saveAdminPresets(rest);
          renderAdmin();
          msg.textContent = "已从本机 Cookie 删除该配置";
        };
      }
    }
  };

  renderAdmin();
}

await load();
