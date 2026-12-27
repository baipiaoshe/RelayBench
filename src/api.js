import { classifyAndScoreAttempt, SCORERS } from "./scorers.js";
import { hasSmtpConfig, resolveMailFrom, sendSmtpMail } from "./smtp.js";
import {
  EFFORT_TIERS,
  formatModelWithEffort,
  normalizeEfforts,
} from "./effort.js";
import {
  ABANDON_LOCK_24H,
  ABANDON_WARN_24H,
  QUIZ_MAX_COUNT,
  QUIZ_MIN_COUNT,
  buildMerkleTree,
  computeSessionDeadlineSec,
  generateDynamicProbe,
  generateMultiTurnSplitProbe,
  getMerkleProof,
  permuteMcqQuestion,
  sha256Hex,
  verifyMerkleProof,
} from "./anticheat.js";

const EVALSCOPE_AXES = ["gsm8k", "mmlu", "ceval", "arc", "ifeval"];
const EVALSCOPE_WEIGHTS = {
  ifeval: 0.25,
  arc: 0.2,
  mmlu: 0.2,
  ceval: 0.2,
  gsm8k: 0.15,
};
function inferEvalScopeAxis(sampleId, explicitDataset) {
  const ds = String(explicitDataset || "").trim().toLowerCase();
  if (EVALSCOPE_AXES.includes(ds)) return ds;
  const sid = String(sampleId || "").trim().toLowerCase();
  if (sid.startsWith("aime") || sid.startsWith("math500") || sid.startsWith("math_500")) return "gsm8k";
  if (sid.startsWith("gpqa") || sid.startsWith("super_gpqa_sci")) return "arc";
  if (sid.startsWith("mmlu_pro") || sid.startsWith("super_gpqa_gen")) return "mmlu";
  for (const ax of EVALSCOPE_AXES) {
    if (sid.startsWith(ax + "#") || sid.startsWith(`priv#${ax}#`) || sid.startsWith(ax + "-") || sid.startsWith(ax + "_")) {
      return ax;
    }
  }
  return null;
}
function summarizeEvalScopeDims(items) {
  const sums = Object.fromEntries(EVALSCOPE_AXES.map((k) => [k, 0]));
  const counts = Object.fromEntries(EVALSCOPE_AXES.map((k) => [k, 0]));
  for (const it of items) {
    if (it.probe_kind === "multiturn_split") continue;
    const ax = inferEvalScopeAxis(it.sample_id ?? it.sample, it.dataset);
    if (!ax) continue;
    counts[ax] += 1;
    sums[ax] += it.outcome === "ok" && Number.isFinite(it.score) ? it.score : 0;
  }
  const dims = {};
  let covered = 0;
  let weightedSum = 0;
  let weightSum = 0;
  for (const ax of EVALSCOPE_AXES) {
    if (counts[ax] > 0) {
      const v = Number(((100 * sums[ax]) / counts[ax]).toFixed(2));
      dims[ax] = v;
      covered += 1;
      const w = EVALSCOPE_WEIGHTS[ax] || 0.2;
      weightedSum += v * w;
      weightSum += w;
    } else {
      dims[ax] = null;
    }
  }
  return {
    dims,
    counts,
    covered,
    overall: weightSum > 0 ? Number((weightedSum / weightSum).toFixed(2)) : null,
  };
}
function buildStabilityProfile(r) {
  const req = Math.max(1, r.requests || 0);
  const trunc = (r.truncations || 0) / req;
  const anom = (r.anomalies || 0) / req;
  const fail = (r.failures || 0) / req;
  const issue = Math.min(1, trunc + anom + fail);
  return {
    grade: Number(Number(r.score ?? r.grade ?? 0).toFixed(2)),
    normal_rate: Number(((1 - issue) * 100).toFixed(2)),
    anti_truncation: Number(((1 - trunc) * 100).toFixed(2)),
    finish_norm: Number(((1 - anom) * 100).toFixed(2)),
    availability: Number(((1 - fail) * 100).toFixed(2)),
    requests: r.requests || 0,
  };
}

const check = (v, msg = "字段或格式错误", status = 400) => {
  if (!v) throw Object.assign(new Error(msg), { status });
};
const text = (x) => {
  check(
    typeof x === "string" &&
      x.trim() === x &&
      x.length &&
      x.length <= 120 &&
      !/[\x00-\x1f]/.test(x),
  );
  return x;
};
const num = (x, max = 1e10) => {
  check(Number.isSafeInteger(x) && x >= 0 && x <= max);
  return x;
};
const hash = async (x) =>
  Array.from(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(x)),
    ),
    (v) => v.toString(16).padStart(2, "0"),
  ).join("");
const hex = (bytes) =>
  Array.from(bytes, (v) => v.toString(16).padStart(2, "0")).join("");
const fromHex = (str) => {
  if (typeof str !== "string" || str.length % 2 !== 0) return null;
  const out = new Uint8Array(str.length / 2);
  for (let i = 0; i < out.length; i++) {
    const b = parseInt(str.slice(i * 2, i * 2 + 2), 16);
    if (!Number.isFinite(b)) return null;
    out[i] = b;
  }
  return out;
};
const equalConst = (a, b) => {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length)
    return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
};
async function hashPassword(password) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    key,
    256,
  );
  return `pbkdf2$${hex(salt)}$${hex(new Uint8Array(bits))}`;
}
async function verifyPassword(password, stored) {
  const parts = String(stored || "").split("$");
  if (parts.length !== 3 || parts[0] !== "pbkdf2") return false;
  const salt = fromHex(parts[1]);
  if (!salt) return false;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
    "PBKDF2",
    false,
    ["deriveBits"],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: "PBKDF2", salt, iterations: 100000, hash: "SHA-256" },
    key,
    256,
  );
  return equalConst(hex(new Uint8Array(bits)), parts[2]);
}
const NOLINK_PREFIX = "nolink://";
export function publicStationUrl(raw) {
  const s = String(raw || "");
  return !s || s.startsWith(NOLINK_PREFIX) ? "" : s;
}
function encodeOptionalStationUrl(raw) {
  const s = raw == null ? "" : String(raw).trim();
  if (!s) return `${NOLINK_PREFIX}${crypto.randomUUID()}`;
  return canonical(s);
}
export function canonical(s) {
  check(
    /^https:\/\/[a-z0-9.-]+(?::443)?(?:\/[a-z0-9._~-]+)*\/*$/i.test(text(s)) &&
      !/\/\.{1,2}(\/|$)/.test(s),
    "请输入 HTTPS 域名及 API 前缀",
  );
  let u;
  try {
    u = new URL(s);
  } catch {
    check(false, "地址无效");
  }
  u.hostname = u.hostname.replace(/\.$/, "");
  check(
    /\.[a-z]{2,}$/i.test(u.hostname) &&
      !u.hostname.endsWith(".localhost") &&
      !/\/(completions|responses|messages)\/*$/i.test(s),
    "请填写基础地址而非推理端点",
  );
  return u.href.replace(/\/+$/, "");
}
export function canonicalSelfTestUrl(s) {
  const raw = text(s);
  check(
    /^https?:\/\/(?:\[[0-9a-f:.]+\]|[a-z0-9.-]+)(?::\d{1,5})?(?:\/[a-z0-9._~-]+)*\/*$/i.test(
      raw,
    ) && !/\/\.{1,2}(\/|$)/.test(raw),
    "请输入规范的 HTTP 或 HTTPS API 基础地址",
  );
  let u;
  try {
    u = new URL(raw);
  } catch {
    check(false, "地址无效");
  }
  check(!u.username && !u.password, "地址不得包含认证信息");
  check(
    !/\/(completions|responses|messages)\/*$/i.test(u.pathname),
    "请填写基础地址而非推理端点",
  );
  return u.href.replace(/\/+$/, "");
}
function decodeEd25519Spki(publicKey) {
  const decode = (value) =>
    Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
  const trimmed = String(publicKey || "").trim();
  if (trimmed.startsWith("ssh-ed25519 ")) {
    const b64 = trimmed.split(/\s+/)[1] || "";
    const blob = decode(b64);
    if (blob.length !== 51 || blob[18] !== 32) {
      throw new Error("invalid ssh-ed25519 key");
    }
    const prefix = new Uint8Array([
      0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
    ]);
    const spki = new Uint8Array(44);
    spki.set(prefix, 0);
    spki.set(blob.slice(19, 51), 12);
    return spki;
  }
  const pemBody = trimmed
    .replace(/-----BEGIN PUBLIC KEY-----/g, "")
    .replace(/-----END PUBLIC KEY-----/g, "")
    .replace(/\s+/g, "");
  return decode(pemBody);
}
async function verifyUpload(req, publicKey, raw, now) {
  const timestamp = req.headers.get("x-relay-time");
  const signature = req.headers.get("x-relay-signature");
  if (
    !publicKey ||
    !/^\d{10}$/.test(timestamp) ||
    Math.abs(now - Number(timestamp)) > 300 ||
    signature?.length !== 88
  )
    return false;
  try {
    const decode = (value) =>
      Uint8Array.from(atob(value), (c) => c.charCodeAt(0));
    const key = await crypto.subtle.importKey(
      "spki",
      decodeEd25519Spki(publicKey),
      "Ed25519",
      false,
      ["verify"],
    );
    const payload = new TextEncoder().encode(
      `RelayBench-v1\nPOST\n${req.url}\n${timestamp}\n${raw}`,
    );
    return await crypto.subtle.verify(
      "Ed25519",
      key,
      decode(signature),
      payload,
    );
  } catch {
    return false;
  }
}
export async function api(req, env) {
  const url = new URL(req.url),
    p = url.pathname,
    db = env.DB,
    now = Math.floor(Date.now() / 1000);
  const query = (sql, ...values) =>
    values.length ? db.prepare(sql).bind(...values) : db.prepare(sql);
  const rows = async (...args) => (await query(...args).all()).results;
  const json = (x, status = 200) =>
    Response.json(x, {
      status,
      headers: {
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Referrer-Policy": "no-referrer",
      },
    });
  const clientIp = () => req.headers.get("cf-connecting-ip") || "local";
  const userDailyLimit = Math.max(1, Number(env.USER_DAILY_SUBMIT_LIMIT) || 3);
  const ipDailyLimit = Math.max(1, Number(env.IP_DAILY_SUBMIT_LIMIT) || 6);
  const dayStart = Math.floor(now / 86400) * 86400;
  const hitLimit = async (key, scope, windowSec, maxHits, msg) => {
    const rec = await query(
      "INSERT INTO limits VALUES (?,1) ON CONFLICT(bucket) DO UPDATE SET hits=hits+1 RETURNING hits",
      await hash([key, scope, Math.floor(now / windowSec)].join("|")),
    ).first();
    check(rec.hits <= maxHits, msg, 429);
    return rec.hits;
  };
  const readLimit = async (key, scope, windowSec) => {
    const rec = await query(
      "SELECT hits FROM limits WHERE bucket=?",
      await hash([key, scope, Math.floor(now / windowSec)].join("|")),
    ).first();
    return rec?.hits || 0;
  };
  const getUserQuota = async (userId) => {
    const row = await query(
      "SELECT count(*) AS n FROM self_tests WHERE user_id=? AND created_at>=?",
      userId,
      dayStart,
    ).first();
    const used = row?.n || 0;
    return {
      daily_used: used,
      daily_limit: userDailyLimit,
      daily_remaining: Math.max(0, userDailyLimit - used),
    };
  };
  const getUserAbandonStats = async (userId) => {
    if (userId == null) {
      return { abandoned_24h: 0, total_24h: 0, active_open: 0, abandon_rate: 0 };
    }
    const since = now - 86400;
    const rec = await query(
      `SELECT
         count(*) AS total_24h,
         sum(CASE WHEN submitted_at IS NULL AND expires_at < ? THEN 1 ELSE 0 END) AS abandoned_24h,
         sum(CASE WHEN submitted_at IS NULL AND expires_at >= ? THEN 1 ELSE 0 END) AS active_open
       FROM quiz_sessions WHERE user_id=? AND created_at>=?`,
      now,
      now,
      userId,
      since,
    ).first();
    const total24 = rec?.total_24h || 0;
    const ab24 = rec?.abandoned_24h || 0;
    const openN = rec?.active_open || 0;
    return {
      abandoned_24h: ab24,
      total_24h: total24,
      active_open: openN,
      abandon_rate: total24 > 0 ? Number((ab24 / total24).toFixed(4)) : 0,
    };
  };
  const isAdmin = () =>
    Boolean(
      env.ADMIN_TOKEN &&
        equalConst(
          req.headers.get("authorization") || "",
          `Bearer ${env.ADMIN_TOKEN}`,
        ),
    );
  const extractUserToken = () => {
    const direct = req.headers.get("x-user-token");
    if (direct && direct.trim()) return direct.trim();
    const auth = req.headers.get("authorization") || "";
    if (auth.startsWith("Bearer ") && !isAdmin()) return auth.slice(7).trim();
    return "";
  };
  const resolveUser = async () => {
    if (isAdmin()) {
      return {
        id: null,
        email: null,
        username: "管理员",
        role: "admin",
        is_admin: true,
        daily_used: 0,
        daily_limit: null,
        daily_remaining: null,
      };
    }
    const tok = extractUserToken();
    if (!tok) return null;
    const tokHash = await hash(`session:${tok}`);
    const u = await query(
      `SELECT u.id,u.email,u.username,s.expires_at FROM user_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires_at>?`,
      tokHash,
      now,
    ).first();
    if (!u) return null;
    const quota = await getUserQuota(u.id);
    return { id: u.id, email: u.email, username: u.username, role: "user", is_admin: false, ...quota };
  };
  const requireUser = async () => {
    const u = await resolveUser();
    check(u, "请先注册并登录账号后再进行前端自测", 401);
    return u;
  };
  const issueUserSession = async (userId) => {
    const rawToken = hex(crypto.getRandomValues(new Uint8Array(32)));
    const tokHash = await hash(`session:${rawToken}`);
    await query(
      "INSERT INTO user_sessions(token_hash,user_id,created_at,expires_at) VALUES(?,?,?,?)",
      tokHash,
      userId,
      now,
      now + 7 * 86400,
    ).run();
    return rawToken;
  };
  const parsePage = (rawPage, rawSize, defSize = 10, maxSize = 50) => {
    const page = Math.max(1, Number.parseInt(rawPage ?? "1", 10) || 1);
    const pageSize = Math.max(
      1,
      Math.min(maxSize, Number.parseInt(rawSize ?? String(defSize), 10) || defSize),
    );
    return { page, pageSize, offset: (page - 1) * pageSize };
  };
  try {
    if (req.method === "GET" && p === "/auth/me") {
      const user = await resolveUser();
      const abandonStats =
        user && !user.is_admin ? await getUserAbandonStats(user.id) : null;
      return json({
        user: user ? { ...user, ...(abandonStats ? { abandon_stats: abandonStats } : {}) } : null,
        ip_daily_limit: ipDailyLimit,
        user_daily_limit: userDailyLimit,
        abandon_warn_24h: ABANDON_WARN_24H,
        abandon_lock_24h: ABANDON_LOCK_24H,
      });
    }
    if (req.method === "GET" && p === "/data") {
      const [stationsList, suitesList, runsList, officialList, latestAttempts, approvedSelfTests] =
        await Promise.all([
          rows(
            "SELECT id,name,canonical_base_url FROM stations WHERE status='approved' ORDER BY id",
          ),
          rows("SELECT * FROM suites"),
          rows(
            `SELECT m.*,s.name,s.canonical_base_url FROM run_metrics m JOIN stations s ON s.id=m.station_id WHERE s.status='approved' AND m.published_at IS NOT NULL AND grade IS NOT NULL ORDER BY ended_at,task_id`,
          ),
          rows(
            "SELECT * FROM manual_baselines WHERE published_at IS NOT NULL ORDER BY ended_at,id",
          ),
          rows(
            `WITH lr AS (
               SELECT task_id,station_id,edition,model,row_number() OVER(PARTITION BY edition,model,station_id ORDER BY ended_at DESC,task_id DESC) AS rn
               FROM run_metrics m JOIN stations s ON s.id=m.station_id
               WHERE s.status='approved' AND m.published_at IS NOT NULL AND grade IS NOT NULL
             ), la AS (
               SELECT a.task_id,a.sample_id,a.outcome,a.score,row_number() OVER(PARTITION BY a.task_id,a.sample_id ORDER BY a.attempt DESC) AS lno
               FROM attempts a JOIN lr ON lr.task_id=a.task_id AND lr.rn=1
             )
             SELECT lr.edition,lr.model,lr.station_id,la.sample_id,la.outcome,la.score
             FROM la JOIN lr ON lr.task_id=la.task_id AND lr.rn=1 WHERE la.lno=1`,
          ),
          rows(
            `SELECT id,station_id,station_name,edition,requested_model,score,requests,truncations,anomalies,failures,attempts_json,promoted_task_id,ended_at
             FROM self_tests WHERE status='approved' ORDER BY ended_at ASC, created_at ASC`,
          ),
        ]);

      const stationAttMap = new Map();
      for (const row of latestAttempts) {
        const k = `${row.edition}|${row.model}|${row.station_id}`;
        if (!stationAttMap.has(k)) stationAttMap.set(k, []);
        stationAttMap.get(k).push(row);
      }

      const stationProfiles = {};
      for (const [k, items] of stationAttMap.entries()) {
        const summary = summarizeEvalScopeDims(items);
        if (summary.covered > 0) stationProfiles[k] = summary;
      }

      const officialProfiles = {};
      for (const st of approvedSelfTests) {
        let attempts = [];
        try {
          attempts = JSON.parse(st.attempts_json || "[]");
        } catch {}
        const ed = st.edition || "Standard 01";
        const mod = st.requested_model;
        if (st.promoted_task_id && st.promoted_task_id.startsWith("official:")) {
          const summary = summarizeEvalScopeDims(attempts);
          officialProfiles[`${ed}|${mod}`] = {
            ...summary,
            label: st.station_name,
            score: Number(Number(st.score).toFixed(2)),
            ended_at: st.ended_at,
            stability: buildStabilityProfile(st),
          };
        } else if (st.station_id != null) {
          const k = `${ed}|${mod}|${st.station_id}`;
          const summary = summarizeEvalScopeDims(attempts);
          if (summary.covered > 0 && (!stationProfiles[k] || summary.covered >= stationProfiles[k].covered)) {
            stationProfiles[k] = summary;
          }
        }
      }

      const RUNS_WINDOW_THRESHOLD = 200;
      const forceWindow30d = url.searchParams.get("window") === "30d";
      const cutoff30d = now - 30 * 86400;
      const applyWindow30d = forceWindow30d || runsList.length > RUNS_WINDOW_THRESHOLD;
      const visibleRuns = applyWindow30d
        ? runsList.filter((r) => r.ended_at >= cutoff30d)
        : runsList;
      const visibleOfficial = applyWindow30d
        ? officialList.filter((o) => o.ended_at >= cutoff30d)
        : officialList;

      return json({
        demo: !!env.localDemo,
        window_days: applyWindow30d ? 30 : null,
        hidden_older_runs: runsList.length - visibleRuns.length,
        hidden_older_official: officialList.length - visibleOfficial.length,
        stations: stationsList.map((s) => ({
          ...s,
          canonical_base_url: publicStationUrl(s.canonical_base_url),
        })),
        suites: suitesList,
        runs: visibleRuns.map((r) => ({
          ...r,
          canonical_base_url: publicStationUrl(r.canonical_base_url),
        })),
        official: visibleOfficial,
        profiles: {
          axes: EVALSCOPE_AXES,
          stations: stationProfiles,
          official: officialProfiles,
        },
      });
    }
    if (req.method === "GET" && p === "/runs") {
      const { page, pageSize, offset } = parsePage(
        url.searchParams.get("page"),
        url.searchParams.get("page_size"),
        10,
        50,
      );
      const ed = url.searchParams.get("edition");
      const mod = url.searchParams.get("model");
      const stId = url.searchParams.get("station_id");
      const where = ["s.status='approved'", "m.published_at IS NOT NULL", "m.grade IS NOT NULL"];
      const args = [];
      if (ed) {
        where.push("m.edition=?");
        args.push(ed);
      }
      if (mod) {
        where.push("m.model=?");
        args.push(mod);
      }
      if (stId && /^\d+$/.test(stId)) {
        where.push("m.station_id=?");
        args.push(Number(stId));
      }
      const wSql = where.join(" AND ");
      const totalRow = await query(
        `SELECT count(*) AS n FROM run_metrics m JOIN stations s ON s.id=m.station_id WHERE ${wSql}`,
        ...args,
      ).first();
      const total = totalRow?.n || 0;
      const items = await rows(
        `SELECT m.*,s.name,s.canonical_base_url FROM run_metrics m JOIN stations s ON s.id=m.station_id WHERE ${wSql} ORDER BY m.ended_at DESC, m.task_id DESC LIMIT ? OFFSET ?`,
        ...args,
        pageSize,
        offset,
      );
      return json({
        items: items.map((r) => ({
          ...r,
          canonical_base_url: publicStationUrl(r.canonical_base_url),
        })),
        total,
        page,
        page_size: pageSize,
        total_pages: Math.max(1, Math.ceil(total / pageSize)),
      });
    }
    if (req.method === "GET" && p === "/selftests") {
      const { page, pageSize, offset } = parsePage(
        url.searchParams.get("page"),
        url.searchParams.get("page_size"),
        10,
        50,
      );
      const totalRow = await query(
        "SELECT count(*) AS n FROM self_tests WHERE status='approved'",
      ).first();
      const total = totalRow?.n || 0;
      const list = await rows(
        `SELECT st.id,st.session_id,st.station_id,st.station_name,st.base_url,st.protocol,st.edition,st.requested_model,st.reported_model,st.suite_name,st.started_at,st.ended_at,st.score,st.samples_total,st.samples_passed,st.requests,st.truncations,st.anomalies,st.failures,st.known_tokens,st.usage_count,st.avg_ttft_ms,st.avg_latency_ms,st.avg_tps,st.attempts_json,st.status,st.reviewed_at,st.promoted_task_id,st.created_at,u.username AS submitter_name
         FROM self_tests st LEFT JOIN users u ON u.id=st.user_id
         WHERE st.status='approved'
         ORDER BY COALESCE(st.reviewed_at,st.created_at) DESC, st.ended_at DESC LIMIT ? OFFSET ?`,
        pageSize,
        offset,
      );
      return json({
        items: list.map(({ attempts_json, ...rest }) => ({
          ...rest,
          attempts: JSON.parse(attempts_json || "[]"),
        })),
        total,
        page,
        page_size: pageSize,
        total_pages: Math.max(1, Math.ceil(total / pageSize)),
      });
    }
    if (req.method === "GET" && p === "/quiz/bank") {
      const [datasets, pubHashes, privHashes] = await Promise.all([
        rows(
          "SELECT dataset, count(*) AS count FROM question_bank WHERE visibility='public' GROUP BY dataset ORDER BY dataset",
        ),
        rows(
          "SELECT sha256 FROM question_bank WHERE visibility='public' ORDER BY sha256",
        ),
        rows(
          "SELECT sha256 FROM question_bank WHERE visibility='private' ORDER BY sha256",
        ),
      ]);
      const total = datasets.reduce((a, r) => a + r.count, 0);
      const [pubTree, privTree] = await Promise.all([
        buildMerkleTree(pubHashes.map((r) => r.sha256)),
        buildMerkleTree(privHashes.map((r) => r.sha256)),
      ]);
      return json({
        total,
        datasets,
        has_private_guard: privHashes.length > 0,
        private_count: privHashes.length,
        public_merkle_root: pubTree.root,
        private_merkle_root: privTree.root,
        min_count: QUIZ_MIN_COUNT,
        max_count: QUIZ_MAX_COUNT,
        abandon_policy: {
          formula: "180s + 45s/题（10.5–40 分钟）",
          warn_24h: ABANDON_WARN_24H,
          lock_24h: ABANDON_LOCK_24H,
        },
      });
    }
    if (req.method === "GET" && p === "/samples")
      return json(
        await rows(
          `SELECT s.sample_id FROM samples s WHERE s.edition=? AND s.model=?
           AND NOT EXISTS (SELECT 1 FROM quiz_samples qs WHERE qs.edition=s.edition AND qs.model=s.model AND qs.sample_id=s.sample_id)
           ORDER BY s.sample_id`,
          url.searchParams.get("edition"),
          url.searchParams.get("model"),
        ),
      );
    if (req.method === "GET" && p === "/stations")
      return json(
        (
          await rows(
            "SELECT id,name,canonical_base_url FROM stations WHERE status='approved' ORDER BY id",
          )
        ).map((s) => ({
          ...s,
          canonical_base_url: publicStationUrl(s.canonical_base_url),
        })),
      );
    if (req.method === "GET" && p === "/run") {
      const id = text(url.searchParams.get("id"));
      const row = await query(
        `SELECT m.*,s.name,s.canonical_base_url FROM run_metrics m JOIN stations s ON s.id=m.station_id WHERE m.task_id=? AND s.status='approved' AND m.published_at IS NOT NULL`,
        id,
      ).first();
      return row
        ? json({
            ...row,
            canonical_base_url: publicStationUrl(row.canonical_base_url),
          })
        : json({ error: "未找到任务" }, 404);
    }
    check(
      req.method === "POST" &&
        req.headers.get("content-type") === "application/json",
      "未找到",
      404,
    );
    const raw = await req.text();
    check(raw.length < 2000000, "文件过大");
    const b = JSON.parse(raw);
    if (p === "/code" || p === "/apply") {
      const email = text(b.email).toLowerCase();
      check(/^[\w.+-]+@[\w.-]+\.[a-z]+$/.test(email), "邮箱格式错误");
      const ip = req.headers.get("cf-connecting-ip") || "local";
      for (const [key, max] of [
        [email, p === "/code" ? 3 : 8],
        [ip, 30],
      ]) {
        const count = await query(
          "INSERT INTO limits VALUES (?,1) ON CONFLICT(bucket) DO UPDATE SET hits=hits+1 RETURNING hits",
          await hash([key, p, Math.floor(now / 600)].join("|")),
        ).first();
        check(count.hits <= max, "操作频繁，请稍后重试", 429);
      }
      const hasSmtp = hasSmtpConfig(env);
      const hasResend = Boolean(env.RESEND_KEY && resolveMailFrom(env));
      check(
        env.CODE_SECRET && (env.mail || hasSmtp || hasResend),
        "邮件服务未配置",
        503,
      );
      const digest = (code) =>
        hash(JSON.stringify([env.CODE_SECRET, email, code]));
      if (p === "/code") {
        const code = String(
          100000 + (crypto.getRandomValues(new Uint32Array(1))[0] % 900000),
        );
        await db.batch([
          query(
            "DELETE FROM email_grants WHERE email=? AND consumed_at IS NULL",
            email,
          ),
          query(
            "INSERT INTO email_grants VALUES (?,?,?,NULL)",
            await digest(code),
            email,
            now + 600,
          ),
        ]);
        const subject = "RelayBench 邮箱验证";
        const bodyText = `验证码 ${code}，10 分钟内有效。`;
        if (env.mail) {
          await env.mail(code, { to: email, subject, text: bodyText });
        } else if (hasSmtp) {
          try {
            await sendSmtpMail(env, { to: email, subject, text: bodyText });
          } catch (err) {
            console.error("SMTP 发信失败:", err?.message || err);
            check(false, "邮件发送失败，请检查 SMTP 配置", 502);
          }
        } else {
          check(
            (
              await fetch("https://api.resend.com/emails", {
                method: "POST",
                headers: {
                  Authorization: `Bearer ${env.RESEND_KEY}`,
                  "Content-Type": "application/json",
                },
                body: JSON.stringify({
                  from: resolveMailFrom(env),
                  to: [email],
                  subject,
                  text: bodyText,
                }),
              })
            ).ok,
            "发送失败",
            502,
          );
        }
        return json({});
      }
      const grant = await digest(text(b.code));
      check(
        await query(
          "SELECT 1 FROM email_grants WHERE id=? AND consumed_at IS NULL AND expires_at>unixepoch()",
          grant,
        ).first(),
        "验证码无效",
      );
      const stationName = text(b.name);
      const rawUrl = b.url == null ? "" : String(b.url).trim();
      const storedUrl = encodeOptionalStationUrl(rawUrl);
      if (!rawUrl) {
        const dupName = await query(
          "SELECT id FROM stations WHERE lower(name)=lower(?) AND status!='rejected'",
          stationName,
        ).first();
        check(!dupName, "已存在同名中转站", 409);
      }
      await query(
        "INSERT INTO stations(name,canonical_base_url,grant_id) VALUES(?,?,?)",
        stationName,
        storedUrl,
        grant,
      ).run();
      return json({});
    }
    if (p === "/auth/register") {
      const email = text(b.email).toLowerCase();
      check(/^[\w.+-]+@[\w.-]+\.[a-z]+$/.test(email), "邮箱格式错误");
      const username = text(b.username);
      check(username.length >= 2 && username.length <= 32, "用户名长度需为 2–32 个字符");
      check(
        typeof b.password === "string" &&
          b.password.length >= 8 &&
          b.password.length <= 128,
        "密码长度需为 8–128 位",
      );
      const ip = clientIp();
      await hitLimit(ip, "/auth/register:10m", 600, 5, "注册操作频繁，请稍后重试");
      await hitLimit(ip, "/auth/register:day", 86400, 8, "当前 IP 今日注册次数已达上限");

      check(env.CODE_SECRET, "验证码服务未配置", 503);
      const code = text(b.code);
      const grant = await hash(JSON.stringify([env.CODE_SECRET, email, code]));
      const validGrant = await query(
        "SELECT id FROM email_grants WHERE id=? AND email=? AND consumed_at IS NULL AND expires_at>?",
        grant,
        email,
        now,
      ).first();
      check(validGrant, "邮箱验证码无效或已过期");

      const exists = await query(
        "SELECT id FROM users WHERE email=?",
        email,
      ).first();
      check(!exists, "该邮箱已注册，请直接登录", 409);

      const pwHash = await hashPassword(b.password);
      await db.batch([
        query(
          "UPDATE email_grants SET consumed_at=? WHERE id=? AND consumed_at IS NULL",
          now,
          grant,
        ),
        query(
          "INSERT INTO users(email,username,password_hash,created_at) VALUES(?,?,?,?)",
          email,
          username,
          pwHash,
          now,
        ),
      ]);
      const created = await query(
        "SELECT id,email,username FROM users WHERE email=?",
        email,
      ).first();
      const token = await issueUserSession(created.id);
      const quota = await getUserQuota(created.id);
      return json({ token, user: { ...created, role: "user", is_admin: false, ...quota } });
    }
    if (p === "/auth/login") {
      const email = text(b.email).toLowerCase();
      check(
        typeof b.password === "string" && b.password.length > 0 && b.password.length <= 128,
        "请输入密码",
      );
      const ip = clientIp();
      await hitLimit(ip, "/auth/login:ip", 600, 15, "登录尝试过于频繁，请稍后再试");
      await hitLimit(email, "/auth/login:email", 600, 8, "该账号登录尝试过多，请稍后再试");

      const userRow = await query(
        "SELECT id,email,username,password_hash FROM users WHERE email=?",
        email,
      ).first();
      check(
        userRow && (await verifyPassword(b.password, userRow.password_hash)),
        "邮箱或密码错误",
        401,
      );
      const token = await issueUserSession(userRow.id);
      const quota = await getUserQuota(userRow.id);
      return json({
        token,
        user: {
          id: userRow.id,
          email: userRow.email,
          username: userRow.username,
          role: "user",
          is_admin: false,
          ...quota,
        },
      });
    }
    if (p === "/auth/logout") {
      const tok = extractUserToken();
      if (tok) {
        await query(
          "DELETE FROM user_sessions WHERE token_hash=?",
          await hash(`session:${tok}`),
        ).run();
      }
      return json({ ok: true });
    }
    if (p === "/quiz/start") {
      const user = await requireUser();
      if (!user.is_admin) {
        check(
          user.daily_remaining > 0,
          `今日账号自测提交已达上限（${user.daily_limit} 份/天），请明天再试`,
          429,
        );
      }
      const forbiddenKeys = new Set([
        "api_key",
        "apikey",
        "key",
        "token",
        "secret",
        "authorization",
        "headers",
      ]);
      const hasSecretPattern = (val) =>
        typeof val === "string" &&
        (/\bsk-[A-Za-z0-9_-]{8,}\b/.test(val) ||
          /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i.test(val));
      const scanNoKey = (obj) => {
        if (!obj || typeof obj !== "object") return;
        if (Array.isArray(obj)) return obj.forEach(scanNoKey);
        for (const [k, v] of Object.entries(obj)) {
          check(!forbiddenKeys.has(k.toLowerCase()), "禁止向后端发送 API Key 或认证头");
          check(!hasSecretPattern(v), "检测到疑似密钥内容，已拒绝请求");
          if (v && typeof v === "object") scanNoKey(v);
        }
      };
      scanNoKey(b);

      if (!user.is_admin) {
        const ip = clientIp();
        await hitLimit(ip, "/quiz/start:ip", 600, 12, "当前 IP 抽题请求频繁，请稍后重试");
        await hitLimit(String(user.id), "/quiz/start:user", 600, 6, "账号抽题请求频繁，请稍后重试");
        const ipDailyUsed = await readLimit(ip, "/selftest:ip:day", 86400);
        check(
          ipDailyUsed < ipDailyLimit,
          `当前 IP 今日自测提交已达上限（${ipDailyLimit} 份/天），请明天再试`,
          429,
        );
        const ab = await getUserAbandonStats(user.id);
        check(
          ab.active_open === 0,
          "存在未提交的进行中抽题会话，请先完成提交或等待该会话超时后再抽题",
          409,
        );
        check(
          ab.abandoned_24h < ABANDON_LOCK_24H,
          `近 24 小时内弃考次数已达上限（${ABANDON_LOCK_24H} 次，未在规定时限内提交），已触发防作弊冷却，请稍后再试`,
          429,
        );
      }

      const asOfficial = Boolean(b.as_official);
      check(!asOfficial || user.is_admin, "仅管理员可发起官方基准自测", 403);

      let stationId = null;
      let stationName = "";
      let baseUrl = "";
      if (asOfficial) {
        baseUrl = canonicalSelfTestUrl(b.base_url);
        stationName = text(
          b.subscription_label || b.station_name || "官方 API 实测",
        );
      } else if (b.station_id != null && b.station_id !== "") {
        const st = await query(
          "SELECT id,name,canonical_base_url FROM stations WHERE id=? AND status='approved'",
          num(b.station_id),
        ).first();
        check(st, "所选站点未通过审核");
        stationId = st.id;
        stationName = st.name;
        const stUrl = publicStationUrl(st.canonical_base_url);
        baseUrl = stUrl || canonicalSelfTestUrl(b.base_url);
      } else {
        baseUrl = canonicalSelfTestUrl(b.base_url);
        stationName = text(b.station_name);
        const matched = await query(
          "SELECT id,name FROM stations WHERE canonical_base_url=? AND status='approved'",
          baseUrl,
        ).first();
        if (matched) {
          stationId = matched.id;
          stationName = matched.name;
        }
      }

      const protocol = text(b.protocol || "chat");
      check(["chat", "responses", "anthropic"].includes(protocol), "协议类型无效");
      const reqModel = text(b.model);
      const latestSuite = await query("SELECT edition FROM suites LIMIT 1").first();
      const ed = b.edition ? text(b.edition) : latestSuite?.edition || "Standard 01";
      const count = num(b.count ?? QUIZ_MIN_COUNT, QUIZ_MAX_COUNT);
      check(
        count >= QUIZ_MIN_COUNT && count <= QUIZ_MAX_COUNT,
        `单次抽题数量需在 ${QUIZ_MIN_COUNT}–${QUIZ_MAX_COUNT} 之间`,
      );
      const requestedEfforts = normalizeEfforts(b.efforts);
      const tierCount = requestedEfforts.length || 1;

      const requestedDs =
        Array.isArray(b.datasets) && b.datasets.length
          ? [...new Set(b.datasets.map(text))]
          : [];

      const pool = requestedDs.length
        ? await rows(
            `SELECT sample_id,dataset,visibility,sha256,prompt,scorer,answer,meta_json FROM question_bank WHERE visibility='public' AND dataset IN (${requestedDs.map(() => "?").join(",")})`,
            ...requestedDs,
          )
        : await rows(
            "SELECT sample_id,dataset,visibility,sha256,prompt,scorer,answer,meta_json FROM question_bank WHERE visibility='public'",
          );
      const privPoolMatched = requestedDs.length
        ? await rows(
            `SELECT sample_id,dataset,visibility,sha256,prompt,scorer,answer,meta_json FROM question_bank WHERE visibility='private' AND dataset IN (${requestedDs.map(() => "?").join(",")})`,
            ...requestedDs,
          )
        : await rows(
            "SELECT sample_id,dataset,visibility,sha256,prompt,scorer,answer,meta_json FROM question_bank WHERE visibility='private'",
          );
      const privPool =
        privPoolMatched.length > 0
          ? privPoolMatched
          : await rows(
              "SELECT sample_id,dataset,visibility,sha256,prompt,scorer,answer,meta_json FROM question_bank WHERE visibility='private'",
            );
      check(pool.length + privPool.length > 0, "题库为空或所选数据集暂无题目", 400);

      // Cryptographically unbiased shuffle & balanced sampling, stealthily mixing:
      // - private anti-cheat bank items (~30%)
      // - option-permuted MCQs (defeats static lookup)
      // - parametric dynamic probe (count >= 3, zero precomputed lookup)
      // - multi-turn split probe (count >= 4, defeats single-turn routing & detects context truncation)
      const randShuffle = (arr) => {
        const out = arr.slice();
        for (let i = out.length - 1; i > 0; i--) {
          const j = crypto.getRandomValues(new Uint32Array(1))[0] % (i + 1);
          [out[i], out[j]] = [out[j], out[i]];
        }
        return out;
      };

      const wantMultiTurn = count >= 25 ? 2 : 1;
      const wantDynamic = count >= 25 ? 2 : 1;
      const staticBudget = Math.max(0, Math.min(count - wantMultiTurn - wantDynamic, pool.length + privPool.length));
      const wantPrivate =
        privPool.length > 0 && staticBudget >= 2
          ? Math.min(privPool.length, Math.max(1, Math.round(staticBudget * 0.35)))
          : privPool.length > 0 && pool.length === 0
            ? Math.min(privPool.length, staticBudget)
            : 0;
      const wantPublic = Math.min(pool.length, staticBudget - wantPrivate);

      const byDs = new Map();
      for (const q of randShuffle(pool)) {
        if (!byDs.has(q.dataset)) byDs.set(q.dataset, []);
        byDs.get(q.dataset).push(q);
      }
      const privByDs = new Map();
      for (const q of randShuffle(privPool)) {
        if (!privByDs.has(q.dataset)) privByDs.set(q.dataset, []);
        privByDs.get(q.dataset).push(q);
      }

      // Proportional weighted sampling across dimensions (25% math / 25% science / 20% knowledge / 15% chinese / 15% ifeval)
      const apportionByWeights = (keys, totalSlots) => {
        if (!keys.length || totalSlots <= 0) return {};
        const rawWeights = keys.map((k) => ({ k, w: EVALSCOPE_WEIGHTS[k] || 0.2 }));
        const sumW = rawWeights.reduce((a, x) => a + x.w, 0);
        const exact = rawWeights.map((x) => {
          const share = (totalSlots * x.w) / sumW;
          return { k: x.k, base: Math.floor(share), rem: share - Math.floor(share) };
        });
        let remSlots = totalSlots - exact.reduce((a, x) => a + x.base, 0);
        for (const x of [...exact].sort((a, b) => b.rem - a.rem)) {
          if (remSlots <= 0) break;
          x.base += 1;
          remSlots -= 1;
        }
        return Object.fromEntries(exact.map((x) => [x.k, x.base]));
      };

      const drawWeightedFromBuckets = (bucketMap, totalTarget) => {
        const keys = randShuffle([...bucketMap.keys()]);
        const quotas = apportionByWeights(keys, totalTarget);
        const out = [];
        for (const k of keys) {
          const b = bucketMap.get(k);
          const qn = quotas[k] || 0;
          for (let i = 0; i < qn && b.length && out.length < totalTarget; i++) {
            out.push(b.pop());
          }
        }
        let guard = 0;
        while (out.length < totalTarget && guard++ < totalTarget + 5) {
          let progressed = false;
          for (const k of keys) {
            const b = bucketMap.get(k);
            if (b.length && out.length < totalTarget) {
              out.push(b.pop());
              progressed = true;
            }
          }
          if (!progressed) break;
        }
        return out;
      };

      const drawnPrivate = drawWeightedFromBuckets(privByDs, wantPrivate);
      const drawnPublic = drawWeightedFromBuckets(byDs, wantPublic);

      const allItems = [...drawnPublic, ...drawnPrivate].map((q) => {
        let finalPrompt = q.prompt;
        let finalAnswer = q.answer;
        let permuted = false;
        if (q.scorer === "mcq_letter") {
          const permRes = permuteMcqQuestion(q.prompt, q.answer);
          if (permRes.permuted) {
            finalPrompt = permRes.prompt;
            finalAnswer = permRes.answer;
            permuted = true;
          }
        }
        return {
          sample_id: q.sample_id,
          dataset: q.dataset,
          visibility: q.visibility || "public",
          probe_kind: permuted ? "permuted" : q.visibility === "private" ? "private" : "public",
          permuted,
          scorer: q.scorer,
          answer: finalAnswer,
          meta: JSON.parse(q.meta_json || "{}"),
          prompt: finalPrompt,
          turns: null,
        };
      });

      const dynPrefs = ["gsm8k", "arc", "ifeval"];
      for (let dIdx = 0; dIdx < wantDynamic; dIdx++) {
        const coveredNow = new Set(allItems.map((x) => x.dataset));
        const pref =
          dynPrefs.find((d) => !coveredNow.has(d)) ||
          dynPrefs[dIdx % dynPrefs.length];
        const dyn = generateDynamicProbe(pref);
        allItems.push({
          sample_id: `dyn#${dyn.dataset}#${crypto.randomUUID().slice(0, 8)}`,
          dataset: dyn.dataset,
          visibility: "private",
          probe_kind: "dynamic",
          permuted: false,
          scorer: dyn.scorer,
          answer: dyn.answer,
          meta: dyn.meta,
          prompt: dyn.prompt,
          turns: null,
        });
      }
      for (let mIdx = 0; mIdx < wantMultiTurn; mIdx++) {
        const mt = generateMultiTurnSplitProbe();
        allItems.push({
          sample_id: `mt#split#${crypto.randomUUID().slice(0, 8)}`,
          dataset: mt.dataset,
          visibility: "private",
          probe_kind: "multiturn_split",
          permuted: false,
          scorer: mt.scorer,
          answer: mt.answer,
          meta: mt.meta,
          prompt: mt.prompt,
          turns: mt.turns,
        });
      }

      const drawn = randShuffle(allItems);
      const sessionId = `qz-${now}-${crypto.randomUUID().slice(0, 12)}`;
      const deadlineSec = computeSessionDeadlineSec(drawn.length, tierCount);
      const expiresAt = now + deadlineSec;

      // Assign opaque per-session slot IDs (q-01, q-02, ...) + build SHA-256 Merkle commitment
      const slots = [];
      const merkleLeaves = [];
      for (let idx = 0; idx < drawn.length; idx++) {
        const q = drawn[idx];
        const slotId = `q-${String(idx + 1).padStart(2, "0")}`;
        const promptBody = q.turns ? q.turns.join("\n---\n") : q.prompt;
        const promptHash = await sha256Hex(promptBody);
        merkleLeaves.push(
          JSON.stringify([sessionId, slotId, q.dataset, promptHash, q.turns ? q.turns.length : 1]),
        );
        slots.push({
          slot_id: slotId,
          sample_id: q.sample_id,
          dataset: q.dataset,
          visibility: q.visibility,
          probe_kind: q.probe_kind,
          permuted: q.permuted,
          prompt_sha256: promptHash,
          scorer: q.scorer,
          answer: q.answer,
          meta: q.meta,
          turns_count: q.turns ? q.turns.length : 1,
        });
      }
      const sessionTree = await buildMerkleTree(merkleLeaves);
      const usedDatasets = [...new Set(drawn.map((q) => q.dataset))].sort();
      await query(
        `INSERT INTO quiz_sessions(session_id,user_id,station_id,station_name,base_url,protocol,edition,model,datasets_json,sample_ids_json,efforts_json,merkle_root,created_at,expires_at,submitted_at)
         VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL)`,
        sessionId,
        user.id,
        stationId,
        stationName,
        baseUrl,
        protocol,
        ed,
        reqModel,
        JSON.stringify(usedDatasets),
        JSON.stringify(slots),
        JSON.stringify(requestedEfforts),
        sessionTree.root,
        now,
        expiresAt,
      ).run();

      // Blind grading + stealth anti-cheat: NEVER return answer, scorer, visibility, probe_kind, or real private sample_id
      return json({
        session_id: sessionId,
        merkle_root: sessionTree.root,
        deadline_sec: deadlineSec,
        expires_at: expiresAt,
        station_id: stationId,
        station_name: stationName,
        base_url: baseUrl,
        protocol,
        edition: ed,
        model: reqModel,
        efforts: requestedEfforts,
        datasets: usedDatasets,
        questions: drawn.map((q, idx) => ({
          sample_id: slots[idx].slot_id,
          dataset: q.dataset,
          prompt: q.prompt,
          ...(q.turns ? { turns: q.turns } : {}),
        })),
      });
    }

    if (p === "/quiz/submit") {
      const user = await requireUser();
      if (!user.is_admin) {
        check(
          user.daily_remaining > 0,
          `今日账号自测提交已达上限（${user.daily_limit} 份/天），请明天再试`,
          429,
        );
      }
      // Strictly block any API key / auth header / key-like strings; response_text is graded & discarded immediately
      const forbiddenKeys = new Set([
        "api_key",
        "apikey",
        "key",
        "token",
        "secret",
        "authorization",
        "headers",
        "prompt",
        "prompts",
        "messages",
      ]);
      const hasSecretPattern = (val) =>
        typeof val === "string" &&
        (/\bsk-[A-Za-z0-9_-]{8,}\b/.test(val) ||
          /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i.test(val));
      const scanClean = (obj) => {
        if (!obj || typeof obj !== "object") return;
        if (Array.isArray(obj)) return obj.forEach(scanClean);
        for (const [k, v] of Object.entries(obj)) {
          check(!forbiddenKeys.has(k.toLowerCase()), "禁止上传 API Key、认证头或提示词");
          check(!hasSecretPattern(v), "检测到疑似密钥内容，已拒绝提交");
          if (v && typeof v === "object") scanClean(v);
        }
      };
      scanClean(b);

      const ip = clientIp();
      if (!user.is_admin) {
        await hitLimit(ip, "/quiz/submit:10m", 600, 10, "提交频繁，请稍后重试");
        const ipDailyUsed = await readLimit(ip, "/selftest:ip:day", 86400);
        check(
          ipDailyUsed < ipDailyLimit,
          `当前 IP 今日自测提交已达上限（${ipDailyLimit} 份/天），请明天再试`,
          429,
        );
      }

      const sessionId = text(b.session_id);
      const sess = await query(
        "SELECT * FROM quiz_sessions WHERE session_id=?",
        sessionId,
      ).first();
      check(sess, "无效的抽题会话 session_id", 404);
      check(
        user.is_admin ? sess.user_id == null : sess.user_id === user.id,
        "该抽题会话不属于当前登录身份",
        403,
      );
      check(sess.submitted_at == null, "该抽题会话已提交，禁止重复提交", 409);
      check(sess.expires_at >= now, "抽题会话已过期，请重新抽题", 410);

      const rawSessionList = JSON.parse(sess.sample_ids_json || "[]");
      // Support opaque slot mappings (including dynamic/multiturn/permuted inline answers) and legacy string[]
      const slotList = rawSessionList.map((entry) =>
        typeof entry === "string"
          ? { slot_id: entry, sample_id: entry, visibility: "public" }
          : entry,
      );
      const slotMap = new Map(slotList.map((s) => [s.slot_id, s]));
      const dbIds = slotList
        .filter((s) => !s.scorer || s.answer == null)
        .map((s) => s.sample_id);

      const isMultiTier = Array.isArray(b.tier_runs);
      const incomingRuns = isMultiTier
        ? b.tier_runs
        : [
            {
              effort: b.effort ?? "default",
              mapping_mode: b.mapping_mode ?? "default",
              request_model: b.request_model ?? null,
              started_at: b.started_at ?? sess.created_at,
              ended_at: b.ended_at ?? now,
              submissions: b.submissions,
            },
          ];
      check(
        incomingRuns.length >= 1 && incomingRuns.length <= 6,
        "提交档位数量需在 1–6 之间",
      );
      const seenEfforts = new Set();
      for (const tr of incomingRuns) {
        const effKey = String(tr?.effort || "default").trim().toLowerCase();
        check(
          effKey === "default" || EFFORT_TIERS.includes(effKey),
          `无效的分级档位：${effKey}`,
        );
        check(!seenEfforts.has(effKey), `存在重复提交的分级档位：${effKey}`);
        seenEfforts.add(effKey);
        check(
          Array.isArray(tr.submissions) && tr.submissions.length === slotList.length,
          "须提交本次抽题会话的全部题目结果",
        );
      }

      const qRows = dbIds.length
        ? await rows(
            `SELECT sample_id,dataset,visibility,scorer,answer,meta_json FROM question_bank WHERE sample_id IN (${dbIds.map(() => "?").join(",")})`,
            ...dbIds,
          )
        : [];
      const qMap = new Map(
        qRows.map((q) => [
          q.sample_id,
          { ...q, meta: JSON.parse(q.meta_json || "{}") },
        ]),
      );

      const allowedErrs = new Set([
        "timeout",
        "network",
        "http",
        "rate_limit",
        "invalid_response",
        "cors",
        "aborted",
        "unknown",
      ]);

      const publishOfficial = Boolean(b.publish_official);
      check(!publishOfficial || user.is_admin, "仅管理员可上报官方基准数据", 403);

      const abandonStats = user.is_admin
        ? { abandoned_24h: 0, total_24h: 0, active_open: 0, abandon_rate: 0 }
        : await getUserAbandonStats(user.id);
      const datasets = JSON.parse(sess.datasets_json || "[]");
      const suiteName = datasets.join(",") || "quiz";

      const gradeTierRun = async (tr) => {
        const effKey = String(tr.effort || "default").trim().toLowerCase();
        const effortVal = effKey === "default" ? null : effKey;
        const mappingMode =
          tr.mapping_mode != null ? text(String(tr.mapping_mode).slice(0, 40)) : "default";
        const seenSlots = new Set();
        const cleanAttempts = [];
        const resultLeaves = [];
        let passed = 0,
          truncations = 0,
          anomalies = 0,
          failures = 0;
        let pubTotal = 0,
          pubPoints = 0,
          privTotal = 0,
          privPoints = 0,
          permTotal = 0,
          permPoints = 0,
          dynTotal = 0,
          dynPoints = 0,
          mtTotal = 0,
          mtPoints = 0,
          singleTotal = 0,
          singlePoints = 0;
        let knownTokens = 0,
          usageCount = 0;
        const ttfts = [],
          lats = [],
          tpsList = [],
          outTokList = [];
        const repModels = new Set();

        for (const sub of tr.submissions) {
          const slotId = text(sub.sample_id);
          const slot = slotMap.get(slotId);
          check(slot && !seenSlots.has(slotId), "题目 ID 不在本次抽题清单中或存在重复");
          seenSlots.add(slotId);
          const dbQ = qMap.get(slot.sample_id);
          const question =
            slot.scorer && slot.answer != null
              ? {
                  sample_id: slot.sample_id,
                  dataset: slot.dataset,
                  visibility: slot.visibility || "private",
                  scorer: slot.scorer,
                  answer: slot.answer,
                  meta: slot.meta || {},
                }
              : dbQ;
          check(question, "题库记录缺失");

          const errClass = sub.error == null || sub.error === "" ? null : text(sub.error);
          if (errClass) check(allowedErrs.has(errClass), "错误类型无效");
          const finishReason =
            sub.finish_reason == null || sub.finish_reason === ""
              ? null
              : text(sub.finish_reason);
          const responseText =
            typeof sub.response_text === "string"
              ? sub.response_text.slice(0, 64000)
              : "";

          const responseHash = await sha256Hex(responseText);
          const graded = classifyAndScoreAttempt({
            finish_reason: finishReason,
            error: errClass,
            response_text: responseText,
            question,
          });

          const pts = graded.outcome === "ok" ? (graded.score ?? 0) : 0;
          const probeKind = slot.probe_kind || (question.visibility === "private" ? "private" : "public");
          if (question.visibility === "private") {
            privTotal++;
            privPoints += pts;
          } else {
            pubTotal++;
            pubPoints += pts;
          }
          if (slot.permuted) {
            permTotal++;
            permPoints += pts;
          }
          if (probeKind === "dynamic" || probeKind === "multiturn_split") {
            dynTotal++;
            dynPoints += pts;
          }
          if (probeKind === "multiturn_split") {
            mtTotal++;
            mtPoints += pts;
          } else {
            singleTotal++;
            singlePoints += pts;
          }

          if (graded.outcome === "ok" && graded.score === 1) passed++;
          else if (graded.outcome === "truncated") truncations++;
          else if (graded.outcome === "abnormal") anomalies++;
          else if (graded.outcome === "failed") failures++;

          const row = {
            sample: question.visibility === "private" ? slotId : question.sample_id,
            dataset: question.dataset,
            outcome: graded.outcome,
          };
          if (probeKind === "multiturn_split") row.probe_kind = "multiturn_split";
          if (graded.finish_reason) row.finish_reason = graded.finish_reason;
          if (errClass) row.error = errClass;
          if (graded.outcome === "ok") row.score = graded.score;

          const lat = sub.latency_ms == null ? null : num(sub.latency_ms, 600000);
          const ttft = sub.ttft_ms == null ? null : num(sub.ttft_ms, 600000);
          if (lat != null) {
            row.latency_ms = lat;
            lats.push(lat);
          }
          if (ttft != null) {
            row.ttft_ms = ttft;
            ttfts.push(ttft);
          }

          const inp = sub.input == null ? null : num(sub.input);
          const out = sub.output == null ? null : num(sub.output);
          const tot = sub.total == null ? null : num(sub.total);
          const hasUsage = (inp ?? 0) > 0 || (out ?? 0) > 0 || (tot ?? 0) > 0;
          if (hasUsage) {
            if (inp != null) row.input = inp;
            if (out != null) {
              row.output = out;
              outTokList.push(out);
            }
            if (tot != null) row.total = tot;
            const t = tot ?? (inp != null && out != null ? inp + out : null);
            if (t != null) {
              knownTokens += t;
              usageCount++;
            }
            if (out && lat && lat > 0) {
              const genMs = Math.max(50, lat - (ttft || 0));
              tpsList.push((out * 1000) / genMs);
            }
          }

          if (sub.reported_model != null && sub.reported_model !== "") {
            const rm = text(sub.reported_model);
            row.reported_model = rm;
            repModels.add(rm);
          }
          cleanAttempts.push(row);
          resultLeaves.push(
            JSON.stringify([
              sessionId,
              effortVal || "default",
              slotId,
              slot.prompt_sha256 || "",
              responseHash,
              graded.outcome,
              graded.outcome === "ok" ? (graded.score ?? 0) : 0,
              lat ?? -1,
            ]),
          );
        }

        const start = num(tr.started_at ?? sess.created_at);
        const end = Math.max(start, num(tr.ended_at ?? now, now + 60));
        const totalN = cleanAttempts.length;
        const points = pubPoints + privPoints;
        const gradeScore = Number(((100 * points) / totalN).toFixed(2));
        const pctOf = (p, t) => (t > 0 ? Number(((100 * p) / t).toFixed(2)) : null);
        const publicScore = pctOf(pubPoints, pubTotal);
        const privateScore = pctOf(privPoints, privTotal);
        const permutedScore = pctOf(permPoints, permTotal);
        const dynamicScore = pctOf(dynPoints, dynTotal);
        const multiturnScore = pctOf(mtPoints, mtTotal);
        const singleScore = pctOf(singlePoints, singleTotal);

        const flags = [];
        if (
          publicScore != null &&
          privateScore != null &&
          publicScore >= 60 &&
          publicScore - privateScore >= 35
        ) {
          flags.push("suspected_lookup");
        }
        if (
          publicScore != null &&
          dynamicScore != null &&
          publicScore >= 60 &&
          publicScore - dynamicScore >= 40
        ) {
          flags.push("dynamic_drop");
        }
        if (
          multiturnScore != null &&
          singleScore != null &&
          singleScore >= 70 &&
          multiturnScore === 0
        ) {
          flags.push("context_truncation_suspect");
        }
        if (!user.is_admin && abandonStats.abandoned_24h >= ABANDON_WARN_24H) {
          flags.push("high_abandon");
        }

        const avg = (arr) =>
          arr.length ? arr.reduce((a, x) => a + x, 0) / arr.length : null;
        const avgTtft = ttfts.length ? Math.round(avg(ttfts)) : null;
        const avgLat = lats.length ? Math.round(avg(lats)) : null;
        const avgTps = tpsList.length ? Number(avg(tpsList).toFixed(2)) : null;
        const avgOutTokens = outTokList.length ? Math.round(avg(outTokList)) : null;
        const reportedModel = [...repModels].join(", ").slice(0, 120) || null;
        const resultTree = await buildMerkleTree(resultLeaves);
        const recordId = effortVal ? `st-${sessionId}-${effortVal}` : `st-${sessionId}`;

        const baseTargetModel = user.is_admin && b.target_model ? text(b.target_model) : sess.model;
        const modelWithEffort = formatModelWithEffort(baseTargetModel, effortVal || "default");
        const editionVal = publishOfficial && b.edition ? text(b.edition) : sess.edition;
        const labelVal = publishOfficial
          ? text(b.subscription_label || sess.station_name || "官方 API 实测")
          : sess.station_name;

        return {
          recordId,
          effortVal,
          effKey,
          mappingMode,
          editionVal,
          modelWithEffort,
          labelVal,
          start,
          end,
          gradeScore,
          publicScore,
          privateScore,
          permutedScore,
          dynamicScore,
          multiturnScore,
          pubTotal,
          privTotal,
          permTotal,
          dynTotal,
          mtTotal,
          totalN,
          passed,
          truncations,
          anomalies,
          failures,
          knownTokens: usageCount ? knownTokens : null,
          usageCount,
          avgTtft,
          avgLat,
          avgTps,
          avgOutTokens,
          reportedModel,
          cleanAttempts,
          resultLeaves,
          resultRoot: resultTree.root,
          flags,
        };
      };

      const gradedRuns = [];
      for (const tr of incomingRuns) {
        gradedRuns.push(await gradeTierRun(tr));
      }

      // Cross-tier silent downgrade detection on same question set (e.g. low vs high/xhigh/max)
      const orderedTierRuns = gradedRuns
        .filter((r) => r.effortVal && EFFORT_TIERS.includes(r.effortVal))
        .sort((a, b2) => EFFORT_TIERS.indexOf(a.effortVal) - EFFORT_TIERS.indexOf(b2.effortVal));
      let tierNoScalingSuspect = false;
      let tierOutRatio = null;
      let tierLatRatio = null;
      if (orderedTierRuns.length >= 2) {
        const lowRun = orderedTierRuns[0];
        const highRun = orderedTierRuns.at(-1);
        const spanSteps =
          EFFORT_TIERS.indexOf(highRun.effortVal) - EFFORT_TIERS.indexOf(lowRun.effortVal);
        if (lowRun.avgOutTokens != null && highRun.avgOutTokens != null) {
          tierOutRatio = Number((highRun.avgOutTokens / Math.max(1, lowRun.avgOutTokens)).toFixed(2));
        }
        if (lowRun.avgLat != null && highRun.avgLat != null) {
          tierLatRatio = Number((highRun.avgLat / Math.max(1, lowRun.avgLat)).toFixed(2));
        }
        if (
          spanSteps >= 2 &&
          lowRun.avgOutTokens != null &&
          highRun.avgOutTokens != null &&
          lowRun.avgOutTokens < 800 &&
          tierOutRatio < 1.15 &&
          lowRun.avgLat != null &&
          highRun.avgLat != null &&
          tierLatRatio < 1.15
        ) {
          tierNoScalingSuspect = true;
          highRun.flags.push("tier_no_scaling_suspect");
        }
      }

      const ipHash = user.is_admin ? null : (await hash(`ip:${ip}`)).slice(0, 16);
      if (!user.is_admin) {
        await hitLimit(
          ip,
          "/selftest:ip:day",
          86400,
          ipDailyLimit,
          `当前 IP 今日自测提交已达上限（${ipDailyLimit} 份/天），请明天再试`,
        );
      }

      const finalStatus = publishOfficial ? "approved" : "pending";
      const reviewedAt = publishOfficial ? now : null;
      const submitBatch = [
        query(
          "UPDATE quiz_sessions SET submitted_at=? WHERE session_id=? AND submitted_at IS NULL",
          now,
          sessionId,
        ),
      ];

      const publicResults = [];
      for (const r of gradedRuns) {
        const antiCheatFlag = r.flags.some((f) =>
          ["suspected_lookup", "dynamic_drop", "context_truncation_suspect", "tier_no_scaling_suspect"].includes(f),
        )
          ? "suspected_cheating"
          : r.flags.includes("high_abandon")
            ? "high_abandon"
            : r.privTotal === 0
              ? "no_private"
              : "normal";
        const antiCheatDetail = {
          session_merkle_root: sess.merkle_root || null,
          result_merkle_root: r.resultRoot,
          result_leaves: r.resultLeaves,
          actual_requested_model: sess.model,
          effort: r.effortVal || "default",
          mapping_mode: r.mappingMode,
          probe_scores: {
            public: r.publicScore,
            private: r.privateScore,
            permuted: r.permutedScore,
            dynamic: r.dynamicScore,
            multiturn: r.multiturnScore,
          },
          probe_counts: {
            public: r.pubTotal,
            private: r.privTotal,
            permuted: r.permTotal,
            dynamic: r.dynTotal,
            multiturn: r.mtTotal,
          },
          abandon_stats: abandonStats,
          flags: r.flags,
        };
        const promotedId = publishOfficial ? `official:${r.recordId}` : null;
        if (publishOfficial) {
          submitBatch.push(
            query(
              "INSERT OR IGNORE INTO suites VALUES(?,?,?,?,?)",
              r.editionVal,
              r.modelWithEffort,
              sess.protocol || "chat",
              "v1",
              "Global",
            ),
            query("INSERT INTO imports VALUES (?)", promotedId),
            query(
              "INSERT INTO manual_baselines VALUES(NULL,?,?,?,?,?,?,?)",
              r.editionVal,
              r.modelWithEffort,
              r.labelVal,
              r.start,
              r.end,
              r.gradeScore,
              now,
            ),
          );
        }
        submitBatch.push(
          query(
            `INSERT INTO self_tests(id,session_id,effort,user_id,submitter_ip_hash,station_id,station_name,base_url,protocol,edition,requested_model,reported_model,suite_name,started_at,ended_at,score,public_score,private_score,private_total,anti_cheat_flag,merkle_root,anti_cheat_json,samples_total,samples_passed,requests,truncations,anomalies,failures,known_tokens,usage_count,avg_ttft_ms,avg_latency_ms,avg_tps,attempts_json,status,reviewed_at,promoted_task_id,created_at)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            r.recordId,
            sessionId,
            r.effortVal,
            user.id,
            ipHash,
            publishOfficial ? null : sess.station_id,
            r.labelVal,
            sess.base_url,
            sess.protocol,
            r.editionVal,
            r.modelWithEffort,
            r.reportedModel,
            suiteName,
            r.start,
            r.end,
            r.gradeScore,
            r.publicScore,
            r.privateScore,
            r.privTotal,
            antiCheatFlag,
            r.resultRoot,
            JSON.stringify(antiCheatDetail),
            r.totalN,
            r.passed,
            r.totalN,
            r.truncations,
            r.anomalies,
            r.failures,
            r.knownTokens,
            r.usageCount,
            r.avgTtft,
            r.avgLat,
            r.avgTps,
            JSON.stringify(r.cleanAttempts),
            finalStatus,
            reviewedAt,
            promotedId,
            now,
          ),
        );

        publicResults.push({
          id: r.recordId,
          effort: r.effortVal || "default",
          mapping_mode: r.mappingMode,
          status: finalStatus,
          merkle_root: r.resultRoot,
          ...(publishOfficial
            ? {
                official: {
                  edition: r.editionVal,
                  model: r.modelWithEffort,
                  subscription_label: r.labelVal,
                  started_at: r.start,
                  ended_at: r.end,
                  score: r.gradeScore,
                },
              }
            : {}),
          record: {
            id: r.recordId,
            session_id: sessionId,
            effort: r.effortVal || "default",
            merkle_root: r.resultRoot,
            submitter_name: user.username,
            station_id: publishOfficial ? null : sess.station_id,
            station_name: r.labelVal,
            base_url: sess.base_url,
            protocol: sess.protocol,
            edition: r.editionVal,
            requested_model: r.modelWithEffort,
            reported_model: r.reportedModel,
            suite_name: suiteName,
            started_at: r.start,
            ended_at: r.end,
            score: r.gradeScore,
            samples_total: r.totalN,
            samples_passed: r.passed,
            requests: r.totalN,
            truncations: r.truncations,
            anomalies: r.anomalies,
            failures: r.failures,
            known_tokens: r.knownTokens,
            usage_count: r.usageCount,
            avg_ttft_ms: r.avgTtft,
            avg_latency_ms: r.avgLat,
            avg_tps: r.avgTps,
            avg_output_tokens: r.avgOutTokens,
            status: finalStatus,
            promoted_task_id: promotedId,
            attempts: r.cleanAttempts,
          },
        });
      }

      await db.batch(submitBatch);
      const updatedQuota = user.is_admin
        ? { daily_used: 0, daily_limit: null, daily_remaining: null }
        : await getUserQuota(user.id);

      const primary = publicResults[0];
      return json({
        ok: true,
        multi_tier: isMultiTier && publicResults.length > 1,
        id: primary.id,
        status: finalStatus,
        merkle_root: primary.merkle_root,
        session_merkle_root: sess.merkle_root || null,
        published_official: publishOfficial,
        ...(primary.official ? { official: primary.official } : {}),
        quota: updatedQuota,
        record: primary.record,
        results: publicResults,
        tier_comparison: {
          same_question_set: true,
          tiers_tested: publicResults.map((x) => x.effort),
          tier_no_scaling_suspect: tierNoScalingSuspect,
          out_ratio: tierOutRatio,
          latency_ratio: tierLatRatio,
        },
      });
    }

    if (p === "/selftest") {
      const user = await requireUser();
      if (!user.is_admin) {
        check(
          user.daily_remaining > 0,
          `今日账号自测提交已达上限（${user.daily_limit} 份/天），请明天再试`,
          429,
        );
      }
      // Direct sanitized submission (also lands in pending approval queue, never auto-public)
      const forbiddenKeys = new Set([
        "api_key",
        "apikey",
        "key",
        "token",
        "secret",
        "authorization",
        "headers",
        "prompt",
        "prompts",
        "messages",
        "response",
        "content",
        "output_text",
      ]);
      const hasSecretPattern = (val) =>
        typeof val === "string" &&
        (/\bsk-[A-Za-z0-9_-]{8,}\b/.test(val) || /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/i.test(val));
      const scanClean = (obj) => {
        if (!obj || typeof obj !== "object") return;
        if (Array.isArray(obj)) {
          for (const item of obj) scanClean(item);
          return;
        }
        for (const [k, v] of Object.entries(obj)) {
          check(!forbiddenKeys.has(k.toLowerCase()), "禁止上传密钥、提示词或原始响应内容");
          check(!hasSecretPattern(v), "检测到疑似密钥内容，已拒绝写入");
          if (v && typeof v === "object") scanClean(v);
        }
      };
      scanClean(b);

      const ip = clientIp();
      let ipHash = null;
      if (!user.is_admin) {
        await hitLimit(ip, "/selftest:10m", 600, 10, "自测记录提交频繁，请稍后重试");
        await hitLimit(
          ip,
          "/selftest:ip:day",
          86400,
          ipDailyLimit,
          `当前 IP 今日自测提交已达上限（${ipDailyLimit} 份/天），请明天再试`,
        );
        ipHash = (await hash(`ip:${ip}`)).slice(0, 16);
      }

      const id = text(b.id);
      const baseUrl = canonicalSelfTestUrl(b.base_url);
      const protocol = text(b.protocol);
      check(["chat", "responses", "anthropic"].includes(protocol), "协议类型无效");
      const reqModel = text(b.requested_model);
      const repModel = b.reported_model == null || b.reported_model === "" ? null : text(b.reported_model);
      const suiteName = text(b.suite_name);
      const ed = b.edition ? text(b.edition) : null;
      const start = num(b.started_at);
      const end = num(b.ended_at, now + 60);
      check(start <= end, "测试时间无效");
      check(Number.isFinite(b.score) && b.score >= 0 && b.score <= 100, "得分范围无效");
      const samplesTotal = num(b.samples_total, 100);
      const samplesPassed = num(b.samples_passed, samplesTotal);
      const requests = num(b.requests, 300);
      check(samplesTotal >= 1 && requests >= 1, "样本数与请求数需大于 0");
      const truncations = num(b.truncations ?? 0, requests);
      const anomalies = num(b.anomalies ?? 0, requests);
      const failures = num(b.failures ?? 0, requests);
      const knownTokens = b.known_tokens == null ? null : num(b.known_tokens);
      const usageCount = num(b.usage_count ?? 0, requests);
      const avgTtft = b.avg_ttft_ms == null ? null : num(b.avg_ttft_ms, 600000);
      const avgLat = b.avg_latency_ms == null ? null : num(b.avg_latency_ms, 600000);
      const avgTps =
        b.avg_tps == null
          ? null
          : (check(Number.isFinite(b.avg_tps) && b.avg_tps >= 0 && b.avg_tps <= 100000), Number(b.avg_tps.toFixed(2)));

      let stationId = null;
      let stationName = text(b.station_name);
      if (b.station_id != null) {
        const st = await query(
          "SELECT id,name FROM stations WHERE id=? AND status='approved'",
          num(b.station_id),
        ).first();
        if (st) {
          stationId = st.id;
          stationName = st.name;
        }
      }

      check(Array.isArray(b.attempts) && b.attempts.length <= 100, "明细格式无效");
      const allowedErrs = new Set([
        "timeout",
        "network",
        "http",
        "rate_limit",
        "invalid_response",
        "cors",
        "aborted",
        "unknown",
      ]);
      const cleanAttempts = b.attempts.map((a) => {
        const outcome = text(a.outcome);
        check(["ok", "truncated", "abnormal", "failed"].includes(outcome));
        const row = {
          sample: text(a.sample),
          outcome,
        };
        if (a.finish_reason != null) row.finish_reason = text(a.finish_reason);
        if (a.error != null) {
          check(allowedErrs.has(a.error), "错误类型无效");
          row.error = a.error;
        }
        if (outcome === "ok" && a.score != null) {
          check(Number.isFinite(a.score) && a.score >= 0 && a.score <= 1);
          row.score = a.score;
        }
        if (a.latency_ms != null) row.latency_ms = num(a.latency_ms, 600000);
        if (a.ttft_ms != null) row.ttft_ms = num(a.ttft_ms, 600000);
        if (a.input != null) row.input = num(a.input);
        if (a.output != null) row.output = num(a.output);
        if (a.total != null) row.total = num(a.total);
        if (a.reported_model != null && a.reported_model !== "")
          row.reported_model = text(a.reported_model);
        return row;
      });

      await query(
        `INSERT INTO self_tests(id,session_id,user_id,submitter_ip_hash,station_id,station_name,base_url,protocol,edition,requested_model,reported_model,suite_name,started_at,ended_at,score,samples_total,samples_passed,requests,truncations,anomalies,failures,known_tokens,usage_count,avg_ttft_ms,avg_latency_ms,avg_tps,attempts_json,status,reviewed_at,promoted_task_id,created_at)
         VALUES(?,NULL,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,'pending',NULL,NULL,?)`,
        id,
        user.id,
        ipHash,
        stationId,
        stationName,
        baseUrl,
        protocol,
        ed,
        reqModel,
        repModel,
        suiteName,
        start,
        end,
        Number(b.score.toFixed(2)),
        samplesTotal,
        samplesPassed,
        requests,
        truncations,
        anomalies,
        failures,
        knownTokens,
        usageCount,
        avgTtft,
        avgLat,
        avgTps,
        JSON.stringify(cleanAttempts),
        now,
      ).run();
      return json({
        ok: true,
        id,
        status: "pending",
        quota: user.is_admin
          ? { daily_used: 0, daily_limit: null, daily_remaining: null }
          : await getUserQuota(user.id),
      });
    }
    if (p === "/upload") {
      check(
        await verifyUpload(req, env.UPLOAD_PUBLIC_KEY, raw, now),
        "上传签名无效或已过期",
        401,
      );
      check(b?.type === "run", "仅允许上传站点成绩", 403);
    } else check(isAdmin(), "管理令牌无效", 401);
    if (p === "/admin")
      return json(
        (
          await rows(
            "SELECT id,name,canonical_base_url,status FROM stations ORDER BY id DESC",
          )
        ).map((s) => ({
          ...s,
          canonical_base_url: publicStationUrl(s.canonical_base_url),
        })),
      );
    if (p === "/admin/stations") {
      const name = text(b.name);
      const rawUrl = b.url == null ? "" : String(b.url).trim();
      const storedUrl = encodeOptionalStationUrl(rawUrl);
      const status = b.status ? text(b.status) : "approved";
      check(["approved", "pending", "rejected"].includes(status), "站点状态无效");
      if (!rawUrl) {
        const dupName = await query(
          "SELECT id FROM stations WHERE lower(name)=lower(?) AND status!='rejected'",
          name,
        ).first();
        check(!dupName, "已存在同名中转站", 409);
      } else {
        const dupUrl = await query(
          "SELECT id FROM stations WHERE canonical_base_url=?",
          storedUrl,
        ).first();
        check(!dupUrl, "该中转站地址已存在", 409);
      }
      const grantId = `admin:${crypto.randomUUID()}`;
      await db.batch([
        query(
          "INSERT INTO email_grants(id,email,expires_at,consumed_at) VALUES(?,?,?,NULL)",
          grantId,
          "admin@relaybench.local",
          now + 300,
        ),
        query(
          "INSERT INTO stations(name,canonical_base_url,grant_id,status) VALUES(?,?,?,?)",
          name,
          storedUrl,
          grantId,
          status,
        ),
      ]);
      const created = await query(
        "SELECT id,name,canonical_base_url,status FROM stations WHERE grant_id=?",
        grantId,
      ).first();
      return json({
        ok: true,
        station: {
          ...created,
          canonical_base_url: publicStationUrl(created.canonical_base_url),
        },
      });
    }
    if (p === "/admin/stations/update") {
      const id = num(Number(b.id));
      const existing = await query(
        "SELECT id,name,canonical_base_url,status FROM stations WHERE id=?",
        id,
      ).first();
      check(existing, "中转站不存在", 404);
      const nextName = b.name != null ? text(b.name) : existing.name;
      const hasUrlField = Object.prototype.hasOwnProperty.call(b, "url");
      let nextStoredUrl = existing.canonical_base_url;
      if (hasUrlField) {
        const rawUrl = b.url == null ? "" : String(b.url).trim();
        if (!rawUrl) {
          nextStoredUrl = existing.canonical_base_url.startsWith(NOLINK_PREFIX)
            ? existing.canonical_base_url
            : encodeOptionalStationUrl("");
        } else {
          nextStoredUrl = canonical(rawUrl);
          const dupUrl = await query(
            "SELECT id FROM stations WHERE canonical_base_url=? AND id<>?",
            nextStoredUrl,
            id,
          ).first();
          check(!dupUrl, "该中转站地址已存在", 409);
        }
      }
      if (!publicStationUrl(nextStoredUrl)) {
        const dupName = await query(
          "SELECT id FROM stations WHERE lower(name)=lower(?) AND status!='rejected' AND id<>?",
          nextName,
          id,
        ).first();
        check(!dupName, "已存在同名中转站", 409);
      }
      await query(
        "UPDATE stations SET name=?, canonical_base_url=? WHERE id=?",
        nextName,
        nextStoredUrl,
        id,
      ).run();
      return json({
        ok: true,
        station: {
          id,
          name: nextName,
          canonical_base_url: publicStationUrl(nextStoredUrl),
          status: existing.status,
        },
      });
    }
    if (p === "/admin/runs") {
      const kind = b.type ? text(b.type) : "";
      check(["", "run", "official"].includes(kind), "记录类型无效");
      const { page, pageSize, offset } = parsePage(b.page, b.page_size, 10, 50);
      const cutoff30d = now - 30 * 86400;
      const [runRows, offRows, oldStRow] = await Promise.all([
        kind === "official"
          ? Promise.resolve([])
          : rows(
              `SELECT m.task_id AS id, 'run' AS record_type, m.station_id, s.name AS label, m.edition, m.model, m.grade AS score, m.tested, m.requests, m.truncations, m.anomalies, m.failures, m.started_at, m.ended_at
               FROM run_metrics m JOIN stations s ON s.id=m.station_id
               WHERE m.published_at IS NOT NULL ORDER BY m.ended_at DESC, m.task_id DESC`,
            ),
        kind === "run"
          ? Promise.resolve([])
          : rows(
              `SELECT id, 'official' AS record_type, NULL AS station_id, subscription_label AS label, edition, model, score, NULL AS tested, NULL AS requests, NULL AS truncations, NULL AS anomalies, NULL AS failures, started_at, ended_at
               FROM manual_baselines WHERE published_at IS NOT NULL ORDER BY ended_at DESC, id DESC`,
            ),
        query("SELECT count(*) AS n FROM self_tests WHERE ended_at < ?", cutoff30d).first(),
      ]);
      const merged = [...runRows, ...offRows].sort((a, b2) => (b2.ended_at || 0) - (a.ended_at || 0));
      const total = merged.length;
      const items = merged.slice(offset, offset + pageSize);
      const olderRuns = runRows.filter((r) => (r.ended_at || 0) < cutoff30d).length;
      const olderOfficial = offRows.filter((r) => (r.ended_at || 0) < cutoff30d).length;
      return json({
        items,
        total,
        page,
        page_size: pageSize,
        total_pages: Math.max(1, Math.ceil(total / pageSize)),
        older_than_30d_runs: olderRuns,
        older_than_30d_official: olderOfficial,
        older_than_30d_selftests: oldStRow?.n || 0,
      });
    }
    if (p === "/admin/runs/delete") {
      const delType = text(b.type);
      check(["run", "official", "selftest", "older_than"].includes(delType), "删除类型无效");

      if (delType === "run") {
        const taskId = text(b.task_id || b.id);
        const existing = await query("SELECT task_id FROM runs WHERE task_id=?", taskId).first();
        check(existing, "跑分记录不存在", 404);
        await db.batch([
          query("DELETE FROM attempts WHERE task_id=?", taskId),
          query("DELETE FROM runs WHERE task_id=?", taskId),
          query("DELETE FROM imports WHERE id=?", taskId),
          query("UPDATE self_tests SET promoted_task_id=NULL WHERE promoted_task_id=?", taskId),
        ]);
        return json({ ok: true, type: "run", deleted: 1, task_id: taskId });
      }

      if (delType === "official") {
        const offId = num(Number(b.id));
        const existing = await query("SELECT id FROM manual_baselines WHERE id=?", offId).first();
        check(existing, "官方基准记录不存在", 404);
        await query("DELETE FROM manual_baselines WHERE id=?", offId).run();
        return json({ ok: true, type: "official", deleted: 1, id: offId });
      }

      if (delType === "selftest") {
        const stId = text(b.id);
        const rec = await query(
          "SELECT id, edition, requested_model, station_name, started_at, ended_at, promoted_task_id FROM self_tests WHERE id=?",
          stId,
        ).first();
        check(rec, "自测记录不存在", 404);
        const cascade = b.cascade !== false;
        const delBatch = [];
        if (cascade && rec.promoted_task_id) {
          if (rec.promoted_task_id.startsWith("official:")) {
            delBatch.push(
              query(
                "DELETE FROM manual_baselines WHERE edition=? AND model=? AND subscription_label=? AND started_at=? AND ended_at=?",
                rec.edition || "Standard 01",
                rec.requested_model,
                rec.station_name,
                rec.started_at,
                rec.ended_at,
              ),
              query("DELETE FROM imports WHERE id=?", rec.promoted_task_id),
            );
          } else {
            delBatch.push(
              query("DELETE FROM attempts WHERE task_id=?", rec.promoted_task_id),
              query("DELETE FROM runs WHERE task_id=?", rec.promoted_task_id),
              query("DELETE FROM imports WHERE id=?", rec.promoted_task_id),
            );
          }
        }
        delBatch.push(query("DELETE FROM self_tests WHERE id=?", stId));
        await db.batch(delBatch);
        return json({ ok: true, type: "selftest", deleted: 1, id: stId, cascaded: Boolean(cascade && rec.promoted_task_id) });
      }

      // Batch cleanup older than N days (default 30 days)
      const days = num(Number(b.days ?? 30), 3650);
      check(days >= 1, "清理天数至少为 1 天");
      const cutoff = now - days * 86400;
      const includeOfficial = b.include_official !== false;
      const includeSelftests = b.include_selftests !== false;

      const oldRuns = await rows("SELECT task_id FROM runs WHERE ended_at < ?", cutoff);
      const oldOff = includeOfficial
        ? await rows("SELECT id FROM manual_baselines WHERE ended_at < ?", cutoff)
        : [];
      const oldSt = includeSelftests
        ? await rows("SELECT id FROM self_tests WHERE ended_at < ?", cutoff)
        : [];

      const delBatch = [];
      for (const r of oldRuns) {
        delBatch.push(
          query("DELETE FROM attempts WHERE task_id=?", r.task_id),
          query("DELETE FROM runs WHERE task_id=?", r.task_id),
          query("DELETE FROM imports WHERE id=?", r.task_id),
          query("UPDATE self_tests SET promoted_task_id=NULL WHERE promoted_task_id=?", r.task_id),
        );
      }
      if (includeOfficial && oldOff.length) {
        delBatch.push(query("DELETE FROM manual_baselines WHERE ended_at < ?", cutoff));
      }
      if (includeSelftests && oldSt.length) {
        delBatch.push(query("DELETE FROM self_tests WHERE ended_at < ?", cutoff));
      }
      if (delBatch.length) await db.batch(delBatch);

      return json({
        ok: true,
        type: "older_than",
        days,
        cutoff,
        deleted_runs: oldRuns.length,
        deleted_official: oldOff.length,
        deleted_selftests: oldSt.length,
      });
    }
    if (p === "/review") {
      check(["approved", "rejected"].includes(b.status));
      await query(
        "UPDATE stations SET status=? WHERE id=?",
        b.status,
        num(b.id),
      ).run();
      return json({});
    }
    if (p === "/admin/selftests") {
      const stFilter = b.status ? text(b.status) : null;
      const { page, pageSize, offset } = parsePage(b.page, b.page_size, 10, 50);
      const pendingRow = await query(
        "SELECT count(*) AS n FROM self_tests WHERE status='pending'",
      ).first();
      const totalRow = stFilter
        ? await query(
            "SELECT count(*) AS n FROM self_tests WHERE status=?",
            stFilter,
          ).first()
        : await query("SELECT count(*) AS n FROM self_tests").first();
      const total = totalRow?.n || 0;
      const list = stFilter
        ? await rows(
            `SELECT st.*, u.username AS submitter_name, u.email AS submitter_email, qs.model AS session_model, qs.sample_ids_json AS session_samples_json, qs.created_at AS session_created_at, qs.submitted_at AS session_submitted_at
             FROM self_tests st
             LEFT JOIN users u ON u.id=st.user_id
             LEFT JOIN quiz_sessions qs ON qs.session_id=st.session_id
             WHERE st.status=? ORDER BY st.created_at DESC LIMIT ? OFFSET ?`,
            stFilter,
            pageSize,
            offset,
          )
        : await rows(
            `SELECT st.*, u.username AS submitter_name, u.email AS submitter_email, qs.model AS session_model, qs.sample_ids_json AS session_samples_json, qs.created_at AS session_created_at, qs.submitted_at AS session_submitted_at
             FROM self_tests st
             LEFT JOIN users u ON u.id=st.user_id
             LEFT JOIN quiz_sessions qs ON qs.session_id=st.session_id
             ORDER BY CASE st.status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, st.created_at DESC LIMIT ? OFFSET ?`,
            pageSize,
            offset,
          );
      return json({
        items: list.map(({ attempts_json, session_samples_json, anti_cheat_json, ...rest }) => {
          let ac = null;
          try {
            ac = anti_cheat_json ? JSON.parse(anti_cheat_json) : null;
          } catch {}
          if (ac) {
            const { result_leaves, ...acPublic } = ac;
            ac = { ...acPublic, leaf_count: Array.isArray(result_leaves) ? result_leaves.length : 0 };
          }
          return {
            ...rest,
            attempts: JSON.parse(attempts_json || "[]"),
            session_samples: session_samples_json
              ? JSON.parse(session_samples_json)
              : null,
            anti_cheat: ac,
          };
        }),
        total,
        pending_count: pendingRow?.n || 0,
        page,
        page_size: pageSize,
        total_pages: Math.max(1, Math.ceil(total / pageSize)),
      });
    }
    if (p === "/admin/merkle-proof") {
      const id = text(b.id);
      const rec = await query(
        "SELECT id,session_id,merkle_root,anti_cheat_json FROM self_tests WHERE id=?",
        id,
      ).first();
      check(rec, "未找到该自测记录", 404);
      const ac = rec.anti_cheat_json ? JSON.parse(rec.anti_cheat_json) : null;
      const leaves = ac?.result_leaves || [];
      check(leaves.length > 0, "该记录无 Merkle 叶子明细", 400);
      const idx = b.slot_index == null ? 0 : num(b.slot_index, leaves.length - 1);
      const tree = await buildMerkleTree(leaves);
      const proof = getMerkleProof(tree, idx);
      const verified = await verifyMerkleProof(leaves[idx], proof, rec.merkle_root);
      return json({
        id: rec.id,
        session_id: rec.session_id,
        session_merkle_root: ac.session_merkle_root,
        result_merkle_root: rec.merkle_root,
        slot_index: idx,
        total_leaves: leaves.length,
        leaf_payload: leaves[idx],
        proof,
        verified,
      });
    }
    if (p === "/admin/selftests/review") {
      const id = text(b.id);
      const action = text(b.action);
      check(
        ["approve", "approve_promote", "approve_official", "reject"].includes(action),
        "审核动作无效",
      );
      const rec = await query("SELECT * FROM self_tests WHERE id=?", id).first();
      check(rec, "未找到待审核记录", 404);

      if (action === "reject") {
        await query(
          "UPDATE self_tests SET status='rejected', reviewed_at=? WHERE id=?",
          now,
          id,
        ).run();
        return json({ ok: true, id, status: "rejected" });
      }

      if (action === "approve") {
        await query(
          "UPDATE self_tests SET status='approved', reviewed_at=? WHERE id=?",
          now,
          id,
        ).run();
        return json({ ok: true, id, status: "approved" });
      }

      if (action === "approve_official") {
        if (rec.promoted_task_id) {
          return json({
            ok: true,
            id,
            status: "approved",
            published_official: rec.promoted_task_id.startsWith("official:"),
            promoted_task_id: rec.promoted_task_id,
          });
        }
        const latestSuite = await query("SELECT edition FROM suites LIMIT 1").first();
        const targetEdition = b.edition
          ? text(b.edition)
          : rec.edition || latestSuite?.edition || "Standard 01";
        const targetModel = b.model ? text(b.model) : rec.requested_model;
        const subLabel = b.subscription_label
          ? text(b.subscription_label)
          : rec.station_name || "官方 API 实测";
        const officialId = `official:${id}`;
        await db.batch([
          query(
            "INSERT OR IGNORE INTO suites VALUES(?,?,?,?,?)",
            targetEdition,
            targetModel,
            rec.protocol || "chat",
            "v1",
            "Global",
          ),
          query("INSERT INTO imports VALUES (?)", officialId),
          query(
            "INSERT INTO manual_baselines VALUES(NULL,?,?,?,?,?,?,?)",
            targetEdition,
            targetModel,
            subLabel,
            rec.started_at,
            rec.ended_at,
            rec.score,
            now,
          ),
          query(
            "UPDATE self_tests SET status='approved', reviewed_at=?, edition=?, requested_model=?, promoted_task_id=? WHERE id=?",
            now,
            targetEdition,
            targetModel,
            officialId,
            id,
          ),
        ]);
        return json({
          ok: true,
          id,
          status: "approved",
          published_official: true,
          promoted_task_id: officialId,
        });
      }

      // action === "approve_promote": approve AND merge directly into main leaderboard runs
      let stationId = b.station_id != null && b.station_id !== ""
        ? num(b.station_id)
        : rec.station_id;
      if (!stationId) {
        const matched = await query(
          "SELECT id FROM stations WHERE canonical_base_url=? AND status='approved'",
          rec.base_url,
        ).first();
        stationId = matched?.id ?? null;
      }
      check(stationId != null, "并入主排行榜前需先选择或通过审核对应的中转站");
      const approvedSt = await query(
        "SELECT id FROM stations WHERE id=? AND status='approved'",
        stationId,
      ).first();
      check(approvedSt, "目标中转站未通过审核，无法并入主排行榜");

      if (rec.promoted_task_id) {
        return json({
          ok: true,
          id,
          status: "approved",
          promoted_task_id: rec.promoted_task_id,
        });
      }

      const latestSuite = await query("SELECT edition FROM suites LIMIT 1").first();
      const targetEdition = b.edition
        ? text(b.edition)
        : rec.edition || latestSuite?.edition || "Standard 01";
      const targetModel = b.model ? text(b.model) : rec.requested_model;
      const attempts = JSON.parse(rec.attempts_json || "[]");
      check(Array.isArray(attempts) && attempts.length > 0, "无可并榜的题目明细");

      const taskId = rec.id;
      const batch = [
        query(
          "INSERT OR IGNORE INTO suites VALUES(?,?,?,?,?)",
          targetEdition,
          targetModel,
          rec.protocol || "chat",
          "v1",
          "Global",
        ),
      ];
      for (const a of attempts) {
        const sid = text(a.sample);
        batch.push(
          query(
            `INSERT OR IGNORE INTO quiz_samples(edition,model,sample_id)
             SELECT ?,?,? WHERE NOT EXISTS (SELECT 1 FROM samples WHERE edition=? AND model=? AND sample_id=?)`,
            targetEdition,
            targetModel,
            sid,
            targetEdition,
            targetModel,
            sid,
          ),
        );
        batch.push(
          query(
            "INSERT OR IGNORE INTO samples VALUES(?,?,?)",
            targetEdition,
            targetModel,
            sid,
          ),
        );
      }
      batch.push(query("INSERT INTO imports VALUES (?)", taskId));
      batch.push(
        query(
          "INSERT INTO runs VALUES(?,?,?,?,'eval',?,?,'completed','quiz_promoted',?)",
          taskId,
          stationId,
          targetEdition,
          targetModel,
          rec.started_at,
          rec.ended_at,
          now,
        ),
      );

      const counts = new Map();
      const span = Math.max(0, rec.ended_at - rec.started_at);
      attempts.forEach((a, idx) => {
        const sid = text(a.sample);
        const n = (counts.get(sid) || 0) + 1;
        counts.set(sid, n);
        const reqAt =
          attempts.length > 1
            ? rec.started_at + Math.floor((span * idx) / (attempts.length - 1))
            : rec.started_at;
        const outcome = a.outcome;
        batch.push(
          query(
            "INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
            taskId,
            targetEdition,
            targetModel,
            sid,
            n,
            reqAt,
            outcome,
            a.finish_reason ?? null,
            a.error ?? null,
            a.input ?? null,
            a.output ?? null,
            a.total ?? null,
            outcome === "ok" ? (a.score ?? 0) : null,
          ),
        );
      });
      batch.push(
        query(
          "UPDATE self_tests SET status='approved', reviewed_at=?, station_id=?, edition=?, requested_model=?, promoted_task_id=? WHERE id=?",
          now,
          stationId,
          targetEdition,
          targetModel,
          taskId,
          id,
        ),
      );
      await db.batch(batch);
      return json({
        ok: true,
        id,
        status: "approved",
        promoted_task_id: taskId,
      });
    }
    check(p === "/import" || p === "/upload");
    if (p === "/import" && b.type === "question_bank") {
      check(Array.isArray(b.items) && b.items.length > 0 && b.items.length <= 2000, "题库条目数需在 1–2000 之间");
      const defaultVis = b.visibility === "private" ? "private" : "public";
      const replaceBank = Boolean(b.replace);
      const targetVisSet = new Set(
        b.items.map((item) =>
          item?.visibility === "private" || defaultVis === "private" ? "private" : "public",
        ),
      );
      const targetVisList = [...targetVisSet];
      const existingRows = await rows("SELECT sample_id,sha256,visibility FROM question_bank");
      const existingHashes = new Set();
      const existingIds = new Set();
      let deletedOld = 0;
      for (const r of existingRows) {
        if (replaceBank && targetVisSet.has(r.visibility)) {
          deletedOld++;
          continue;
        }
        existingHashes.add(r.sha256);
        existingIds.add(r.sample_id);
      }
      const insertBatch = [];
      let skippedDuplicates = 0;
      for (const item of b.items) {
        const sid = text(item.sample_id);
        const ds = text(item.dataset);
        const sc = text(item.scorer);
        const vis = item.visibility === "private" || defaultVis === "private" ? "private" : "public";
        check(Object.prototype.hasOwnProperty.call(SCORERS, sc), `不支持的评分器：${sc}`);
        check(typeof item.prompt === "string" && item.prompt.trim().length > 0 && item.prompt.length <= 16000, "题目正文无效");
        const promptTrimmed = item.prompt.trim();
        const ans =
          typeof item.answer === "string"
            ? item.answer
            : JSON.stringify(item.answer ?? "");
        check(ans.length > 0 && ans.length <= 4000, "标准答案无效");
        const computedHash = await hash(`${ds}\0${promptTrimmed}\0${sc}\0${ans}`);
        if (item.sha256 != null && item.sha256 !== "") {
          check(
            String(item.sha256).toLowerCase() === computedHash,
            `题目 ${sid} 的 sha256 哈希与正文不一致`,
          );
        }
        if (existingHashes.has(computedHash) || existingIds.has(sid)) {
          skippedDuplicates++;
          continue;
        }
        existingHashes.add(computedHash);
        existingIds.add(sid);
        insertBatch.push(
          query(
            "INSERT OR IGNORE INTO question_bank(sample_id,dataset,visibility,sha256,prompt,scorer,answer,meta_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
            sid,
            ds,
            vis,
            computedHash,
            promptTrimmed,
            sc,
            ans,
            JSON.stringify(item.meta || {}),
            now,
          ),
        );
      }
      const qBatch = [
        ...(replaceBank
          ? targetVisList.map((vis) =>
              query("DELETE FROM question_bank WHERE visibility=?", vis),
            )
          : []),
        ...insertBatch,
      ];
      if (qBatch.length) await db.batch(qBatch);
      return json({
        ok: true,
        visibility: defaultVis,
        replaced: replaceBank,
        deleted_old: replaceBank ? deletedOld : 0,
        total: b.items.length,
        imported: insertBatch.length,
        skipped_duplicates: skippedDuplicates,
      });
    }
    const e = text(b.edition),
      m = text(b.model),
      batch = [];
    const add = (...args) => batch.push(query(...args));
    if (b.type === "suite") {
      check(
        Array.isArray(b.samples) &&
          b.samples.length &&
          b.samples.length <= 1000,
      );
      add(
        "INSERT INTO suites VALUES(?,?,?,?,?)",
        e,
        m,
        text(b.protocol),
        text(b.version),
        text(b.region),
      );
      for (const id of b.samples)
        add("INSERT INTO samples VALUES(?,?,?)", e, m, text(id));
    } else {
      const start = num(b.start),
        end = num(b.end, now);
      check(start <= end, "测试时间无效");
      const ids = (
        await rows(
          `SELECT s.sample_id FROM samples s WHERE s.edition=? AND s.model=?
           AND NOT EXISTS (SELECT 1 FROM quiz_samples qs WHERE qs.edition=s.edition AND qs.model=s.model AND qs.sample_id=s.sample_id)`,
          e,
          m,
        )
      ).map((r) => r.sample_id);
      check(
        ids.length &&
          Array.isArray(b.samples) &&
          JSON.stringify(ids.sort()) ===
            JSON.stringify(b.samples.slice().sort()),
        "样本清单不匹配，请先创建套件",
      );
      add("INSERT INTO imports VALUES (?)", text(b.id));
      if (b.type === "official") {
        check(Number.isFinite(b.score) && b.score >= 0 && b.score <= 100);
        add(
          "INSERT INTO manual_baselines VALUES(NULL,?,?,?,?,?,?,?)",
          e,
          m,
          text(b.label),
          start,
          end,
          b.score,
          now,
        );
      } else {
        check(
          b.type === "run" &&
            Array.isArray(b.attempts) &&
            b.attempts.length <= 2000,
        );
        check(
          await query(
            "SELECT id FROM stations WHERE id=? AND status='approved'",
            num(b.station),
          ).first(),
          "站点未审核",
        );
        add(
          "INSERT INTO runs VALUES(?,?,?,?,'eval',?,?,'completed',NULL,?)",
          b.id,
          b.station,
          e,
          m,
          start,
          end,
          now,
        );
        const counts = new Map();
        for (const a of b.attempts) {
          const id = text(a.sample),
            n = (counts.get(id) || 0) + 1;
          counts.set(id, n);
          check(ids.includes(id) && num(a.time, end) >= start);
          const reason = a.finish_reason == null ? null : text(a.finish_reason);
          const status = a.error
            ? "failed"
            : ["length", "max_tokens"].includes(reason)
              ? "truncated"
              : ["stop", "end_turn"].includes(reason)
                ? "ok"
                : "abnormal";
          check(
            status !== "ok" ||
              (Number.isFinite(a.score) && a.score >= 0 && a.score <= 1),
            "正常响应需提供 0–1 分数",
          );
          add(
            "INSERT INTO attempts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)",
            b.id,
            e,
            m,
            id,
            n,
            a.time,
            status,
            reason,
            a.error ? text(a.error) : null,
            ...[a.input, a.output, a.total].map((x) =>
              x == null ? null : num(x),
            ),
            status === "ok" ? a.score : null,
          );
        }
        check(counts.size === ids.length, "未完成全部样本");
      }
    }
    await db.batch(batch);
    return json({});
  } catch (err) {
    if (/UNIQUE constraint/.test(err.message))
      return json({ error: "地址、任务 ID 或套件重复" }, 409);
    return json(
      { error: err.status ? err.message : "请检查 JSON 格式及字段" },
      err.status || 400,
    );
  }
}
