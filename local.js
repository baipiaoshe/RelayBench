import "./build.js";
import { existsSync, readFileSync } from "node:fs";
import { database } from "./db.js";
import { openNodeSmtpSocket } from "./node-smtp.js";
import { createServer } from "node:http";

if (existsSync(".env")) {
  for (const rawLine of readFileSync(".env", "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (key in process.env) continue;
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    process.env[key] = val;
  }
}

const { default: worker } = await import("./worker.js");
const demo = !process.env.CLEAN || process.env.CLEAN === "0";
const DB = database(demo ? ":memory:" : "relay.sqlite");
const hasRealMail = Boolean(
  (process.env.SMTP_HOST && process.env.SMTP_HOST.trim()) ||
    (process.env.RESEND_KEY && process.env.RESEND_KEY.trim()),
);
const hasCustomAdminToken = Boolean(
  process.env.ADMIN_TOKEN &&
    process.env.ADMIN_TOKEN.trim() &&
    process.env.ADMIN_TOKEN.trim() !== "change-me-admin-token",
);
const env = {
  DB,
  UPLOAD_PUBLIC_KEY: process.env.UPLOAD_PUBLIC_KEY,
  ADMIN_TOKEN: hasCustomAdminToken
    ? process.env.ADMIN_TOKEN.trim()
    : demo
      ? "demo"
      : crypto.randomUUID(),
  CODE_SECRET:
    process.env.CODE_SECRET &&
    process.env.CODE_SECRET.trim() &&
    process.env.CODE_SECRET.trim() !== "change-me-code-secret"
      ? process.env.CODE_SECRET.trim()
      : crypto.randomUUID(),
  USER_DAILY_SUBMIT_LIMIT: process.env.USER_DAILY_SUBMIT_LIMIT || "3",
  IP_DAILY_SUBMIT_LIMIT: process.env.IP_DAILY_SUBMIT_LIMIT || "6",
  SMTP_HOST: process.env.SMTP_HOST,
  SMTP_PORT: process.env.SMTP_PORT,
  SMTP_SECURE: process.env.SMTP_SECURE,
  SMTP_STARTTLS: process.env.SMTP_STARTTLS,
  SMTP_USER: process.env.SMTP_USER,
  SMTP_PASS: process.env.SMTP_PASS,
  SMTP_FROM: process.env.SMTP_FROM,
  SMTP_EHLO_HOST: process.env.SMTP_EHLO_HOST,
  SMTP_REJECT_UNAUTHORIZED: process.env.SMTP_REJECT_UNAUTHORIZED,
  SMTP_TIMEOUT_MS: process.env.SMTP_TIMEOUT_MS,
  RESEND_KEY: process.env.RESEND_KEY,
  FROM: process.env.FROM,
  smtpConnect: openNodeSmtpSocket,
  localDemo: demo,
  mail: hasRealMail ? undefined : (c) => console.log("本地验证码", c),
};
if (demo) {
  const edition = "Standard 01",
    evalAxes = ["gsm8k", "mmlu", "ceval", "arc", "ifeval"],
    samples = evalAxes.flatMap((ds) =>
      Array.from({ length: 10 }, (_, i) => `${ds}#${String(i + 1).padStart(2, "0")}`),
    );
  // Official real EvalScope intelligence baselines per model (NOT hardcoded 100!)
  const officialModelProfiles = {
    "Model Alpha": {
      label: "官方 API 实测",
      dims: { gsm8k: 93, mmlu: 88, ceval: 85, arc: 91, ifeval: 83 },
      truncations: 0,
      anomalies: 0,
      failures: 1,
    },
    "Model Beta": {
      label: "官方 API 实测",
      dims: { gsm8k: 82, mmlu: 87, ceval: 92, arc: 84, ifeval: 89 },
      truncations: 1,
      anomalies: 0,
      failures: 0,
    },
  };
  const send = async (body) => {
    const r = await worker.fetch(
      new Request("http://localhost/import", {
        method: "POST",
        headers: {
          authorization: `Bearer ${env.ADMIN_TOKEN}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
      env,
    );
    if (!r.ok) throw Error(await r.text());
  };
  for (const [i, name] of [
    "北辰 API",
    "Orbit Relay",
    "云杉智能",
    "Lumen Hub",
    "青岚 API",
    "NovaLink",
  ].entries()) {
    DB.prepare("insert into email_grants values(?,?,unixepoch()+60,NULL)")
      .bind(String(i), "demo@example.org")
      .run();
    DB.prepare(
      "insert into stations(name,canonical_base_url,grant_id,status) values(?,?,?,'approved')",
    )
      .bind(name, `https://relay${i + 1}.example.org/v1`, String(i))
      .run();
  }
  const modelBaseDims = [
    { gsm8k: 91, mmlu: 86, ceval: 83, arc: 89, ifeval: 80 }, // Model Alpha
    { gsm8k: 80, mmlu: 85, ceval: 90, arc: 82, ifeval: 86 }, // Model Beta
    { gsm8k: 76, mmlu: 82, ceval: 87, arc: 88, ifeval: 79 }, // Model Gamma
  ];
  for (const [j, model] of [
    "Model Alpha",
    "Model Beta",
    "Model Gamma",
  ].entries()) {
    await send({
      type: "suite",
      edition,
      model,
      samples,
      protocol: "chat",
      region: "US",
      version: "v1",
    });
    const offProf = officialModelProfiles[model];
    const offAvg = offProf
      ? Object.values(offProf.dims).reduce((a, b) => a + b, 0) / 5
      : null;
    for (const [k, days] of [30, 26, 23, 17, 14, 10, 7, 3, 0].entries()) {
      const end = Math.floor(Date.now() / 1000) - days * 86400 - 3600,
        start = end - 600;
      const base = { model, edition, samples, start, end };
      if (j !== 2 && k % 2 === 0)
        await send({
          ...base,
          type: "official",
          label: offProf.label,
          id: `ref-${j}-${k}`,
          score: Number((offAvg + Math.sin(k) * 1.4).toFixed(2)),
        });
      for (let i = 1; i <= 6; i++)
        await send({
          ...base,
          type: "run",
          id: `run-${i}-${j}-${k}`,
          station: i,
          attempts: samples.map((sample, n) => {
            const ds = evalAxes[Math.floor(n / 10)];
            const dimBase = modelBaseDims[j][ds];
            const stationDelta = -i * 1.9 + (ds === "ifeval" && i >= 4 ? -6 : 0) + (ds === "gsm8k" && i >= 3 ? -3 : 0);
            const rawScore = (dimBase + stationDelta + k * 0.55 + Math.sin(k * 1.9 + i + n) * 3.5) / 100;
            return {
              sample,
              time: start + n * 10,
              input: 300 + n,
              output: 2200 + i * 70 + k * 15 + n,
              finish_reason:
                n === 0 && i > 1
                  ? "length"
                  : n === 1 && i > 3
                    ? "unknown"
                    : "stop",
              error: n === 2 && i > 2 ? "timeout" : null,
              score: Math.max(0.15, Math.min(1, Number(rawScore.toFixed(4)))),
            };
          }),
        });
    }
    // Seed realistic approved Official EvalScope baseline profile (non-100!) for Alpha & Beta
    if (offProf) {
      const nowTs = Math.floor(Date.now() / 1000) - 3600;
      const offAttempts = samples.map((sample, n) => {
        const ds = evalAxes[Math.floor(n / 10)];
        const isTrunc = n === 0 && offProf.truncations > 0;
        const isFail = n === 1 && offProf.failures > 0;
        const outcome = isFail ? "failed" : isTrunc ? "truncated" : "ok";
        return {
          sample,
          dataset: ds,
          outcome,
          finish_reason: isFail ? null : isTrunc ? "max_tokens" : "stop",
          error: isFail ? "timeout" : null,
          score: outcome === "ok" ? Number((offProf.dims[ds] / 100).toFixed(4)) : undefined,
          ttft_ms: 420 + (n % 5) * 35,
          latency_ms: 1950 + (n % 7) * 140,
          input: 280 + n,
          output: 860 + n * 6,
          total: 1140 + n * 7,
        };
      });
      const passed = offAttempts.filter((a) => a.outcome === "ok" && a.score >= 0.85).length;
      const effScore = Number(
        (
          (100 *
            offAttempts.reduce(
              (acc, a) => acc + (a.outcome === "ok" ? a.score : 0),
              0,
            )) /
          offAttempts.length
        ).toFixed(2),
      );
      const offId = `st-demo-official-${j}`;
      DB.prepare(
        `INSERT INTO self_tests(id,session_id,user_id,submitter_ip_hash,station_id,station_name,base_url,protocol,edition,requested_model,reported_model,suite_name,started_at,ended_at,score,public_score,private_score,private_total,anti_cheat_flag,samples_total,samples_passed,requests,truncations,anomalies,failures,known_tokens,usage_count,avg_ttft_ms,avg_latency_ms,avg_tps,attempts_json,status,reviewed_at,promoted_task_id,created_at)
         VALUES(?,NULL,NULL,NULL,NULL,?,?,?,?,?,?,?,?,?,?,?,NULL,0,'no_private',?,?,?,?,?,?,?,?,?,?,?,?,'approved',?,?,?)`,
      )
        .bind(
          offId,
          offProf.label,
          "https://api.official.example/v1",
          "chat",
          edition,
          model,
          model,
          evalAxes.join(","),
          nowTs - 480,
          nowTs,
          effScore,
          effScore,
          offAttempts.length,
          passed,
          offAttempts.length,
          offProf.truncations,
          offProf.anomalies,
          offProf.failures,
          offAttempts.reduce((a, x) => a + x.total, 0),
          offAttempts.length,
          490,
          2380,
          96.4,
          JSON.stringify(offAttempts),
          nowTs,
          `official:${offId}`,
          nowTs,
        )
        .run();
    }
  }

  // Seed multi-tier intelligence variants for Model Alpha (low / medium / high / xhigh)
  // so users immediately see ModelDial-style collapsible effort-tier rows in demo mode
  // without altering Model Alpha's default 14-point or Model Gamma's 9-point smoke.js invariants.
  const alphaTierSpecs = [
    {
      effort: "low",
      dims: { gsm8k: 84, mmlu: 82, ceval: 79, arc: 83, ifeval: 78 },
      offDims: { gsm8k: 86, mmlu: 84, ceval: 81, arc: 85, ifeval: 80 },
      outBase: 1150,
    },
    {
      effort: "medium",
      dims: { gsm8k: 90, mmlu: 87, ceval: 84, arc: 89, ifeval: 83 },
      offDims: { gsm8k: 92, mmlu: 88, ceval: 86, arc: 90, ifeval: 85 },
      outBase: 2050,
    },
    {
      effort: "high",
      dims: { gsm8k: 94, mmlu: 90, ceval: 87, arc: 93, ifeval: 86 },
      offDims: { gsm8k: 96, mmlu: 91, ceval: 89, arc: 94, ifeval: 88 },
      outBase: 3300,
    },
    {
      effort: "xhigh",
      dims: { gsm8k: 96, mmlu: 91, ceval: 86, arc: 95, ifeval: 84 },
      offDims: { gsm8k: 97, mmlu: 92, ceval: 88, arc: 96, ifeval: 86 },
      outBase: 4850,
    },
  ];
  for (const [ti, spec] of alphaTierSpecs.entries()) {
    const tierModel = `Model Alpha~${spec.effort}`;
    await send({
      type: "suite",
      edition,
      model: tierModel,
      samples,
      protocol: "chat",
      region: "US",
      version: "v1",
    });
    const end = Math.floor(Date.now() / 1000) - 3600 + ti * 30;
    const start = end - 600;
    const offAvg = Object.values(spec.offDims).reduce((a, b) => a + b, 0) / 5;
    await send({
      type: "official",
      edition,
      model: tierModel,
      samples,
      label: "官方 API 实测",
      id: `ref-alpha-tier-${spec.effort}`,
      start,
      end,
      score: Number(offAvg.toFixed(2)),
    });
    for (let i = 1; i <= 6; i++) {
      await send({
        type: "run",
        id: `run-tier-${i}-${spec.effort}`,
        edition,
        model: tierModel,
        samples,
        station: i,
        start,
        end,
        attempts: samples.map((sample, n) => {
          const ds = evalAxes[Math.floor(n / 10)];
          const dimBase = spec.dims[ds];
          const stationDelta = -i * 1.6 + (ds === "ifeval" && i >= 4 ? -4.5 : 0);
          const rawScore = (dimBase + stationDelta + Math.sin(ti * 2.1 + i + n) * 2.4) / 100;
          return {
            sample,
            time: start + n * 10,
            input: 310 + n,
            output: spec.outBase + i * 55 + n * 8,
            finish_reason:
              n === 0 && i > 2 && spec.effort === "xhigh"
                ? "length"
                : n === 1 && i > 4
                  ? "unknown"
                  : "stop",
            error: n === 2 && i > 3 ? "timeout" : null,
            score: Math.max(0.18, Math.min(1, Number(rawScore.toFixed(4)))),
          };
        }),
      });
    }
    const offAttempts = samples.map((sample, n) => {
      const ds = evalAxes[Math.floor(n / 10)];
      return {
        sample,
        dataset: ds,
        outcome: "ok",
        finish_reason: "stop",
        score: Number((spec.offDims[ds] / 100).toFixed(4)),
        ttft_ms: 420 + ti * 140 + (n % 5) * 30,
        latency_ms: 1700 + ti * 850 + (n % 7) * 120,
        input: 290 + n,
        output: Math.round(spec.outBase * 0.85) + n * 5,
        total: Math.round(spec.outBase * 0.85) + 290 + n * 6,
      };
    });
    const offId = `st-demo-official-tier-${spec.effort}`;
    DB.prepare(
      `INSERT INTO self_tests(id,session_id,effort,user_id,submitter_ip_hash,station_id,station_name,base_url,protocol,edition,requested_model,reported_model,suite_name,started_at,ended_at,score,public_score,private_score,private_total,anti_cheat_flag,samples_total,samples_passed,requests,truncations,anomalies,failures,known_tokens,usage_count,avg_ttft_ms,avg_latency_ms,avg_tps,attempts_json,status,reviewed_at,promoted_task_id,created_at)
       VALUES(?,NULL,?,NULL,NULL,NULL,?,?,?,?,?,?,?,?,?,?,?,NULL,0,'no_private',?,?,?,?,?,?,?,?,?,?,?,?,'approved',?,?,?)`,
    )
      .bind(
        offId,
        spec.effort,
        "官方 API 实测",
        "https://api.official.example/v1",
        "chat",
        edition,
        tierModel,
        tierModel,
        evalAxes.join(","),
        start,
        end,
        Number(offAvg.toFixed(2)),
        Number(offAvg.toFixed(2)),
        offAttempts.length,
        offAttempts.filter((a) => a.score >= 0.85).length,
        offAttempts.length,
        0,
        0,
        0,
        offAttempts.reduce((a, x) => a + x.total, 0),
        offAttempts.length,
        460 + ti * 140,
        1900 + ti * 850,
        92.5,
        JSON.stringify(offAttempts),
        end,
        `official:${offId}`,
        end,
      )
      .run();
  }

  // Pre-seed a demo self-test user account (demo@relaybench.local / demo123456)
  let demoCode = "";
  const prevMail = env.mail;
  env.mail = (c) => (demoCode = c);
  await worker.fetch(
    new Request("http://127.0.0.1:8787/code", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "demo@relaybench.local" }),
    }),
    env,
  );
  await worker.fetch(
    new Request("http://127.0.0.1:8787/auth/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        email: "demo@relaybench.local",
        username: "演示用户",
        password: "demo123456",
        code: demoCode,
      }),
    }),
    env,
  );
  env.mail = prevMail;
  console.log("演示自测账号: demo@relaybench.local / demo123456");
}
if (hasCustomAdminToken) {
  console.log("本地管理令牌: 已从 .env / 环境变量加载");
} else {
  console.log("本地管理令牌:", env.ADMIN_TOKEN);
}
console.log(
  "运行模式:",
  demo ? "演示内存库 (CLEAN=0)" : "本地持久化 SQLite (relay.sqlite, CLEAN=1)",
);
console.log(
  "发信通道:",
  env.SMTP_HOST
    ? `SMTP (${env.SMTP_HOST}:${env.SMTP_PORT || (env.SMTP_SECURE === "false" ? 587 : 465)})`
    : env.RESEND_KEY
      ? "Resend API"
      : "本地终端模拟验证码（配置 SMTP_HOST 后启用真实发信）",
);
const port = Number(process.env.PORT || 8787);
const host = process.env.HOST || "127.0.0.1";
const MAX_BODY_BYTES = 2_200_000;
const server = createServer(async (req, res) => {
  try {
    let body = "";
    let bodyBytes = 0;
    req.setEncoding("utf8");
    for await (const c of req) {
      bodyBytes += Buffer.byteLength(c, "utf8");
      if (bodyBytes > MAX_BODY_BYTES) {
        res.writeHead(413, {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
        });
        res.end(JSON.stringify({ error: "请求体过大" }));
        req.destroy();
        return;
      }
      body += c;
    }
    const r = await worker.fetch(
      new Request(
        (process.env.LOCAL_PUBLIC_ORIGIN || `http://${host}:${port}`) + req.url,
        {
          method: req.method,
          headers: req.headers,
          body: body || undefined,
        },
      ),
      env,
    );
    res.writeHead(r.status, Object.fromEntries(r.headers));
    res.end(await r.text());
  } catch {
    if (!res.headersSent) {
      res.writeHead(400, { "x-content-type-options": "nosniff" });
      res.end();
    }
  }
});
server.requestTimeout = 30_000;
server.headersTimeout = 10_000;
server.keepAliveTimeout = 5_000;
server.listen(port, host, () => console.log(`http://${host}:${port}`));
