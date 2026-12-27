import test from "node:test";
import assert from "node:assert/strict";
import { database } from "./db.js";
import { api } from "./src/api.js";
import { readFileSync, rmSync } from "node:fs";
test("验证、审核、导入、重试统计、基准隔离和重复保护", async () => {
  let code;
  const env = {
    DB: database(),
    ADMIN_TOKEN: "demo",
    CODE_SECRET: "test",
    USER_DAILY_SUBMIT_LIMIT: "3",
    IP_DAILY_SUBMIT_LIMIT: "5",
    mail: (c) => (code = c),
  };
  async function send(p, b, status = 200, key = "demo", extraHeaders = {}) {
    const res = await api(
      new Request(
        "http://localhost/" + p,
        b
          ? {
              method: "POST",
              headers: {
                "content-type": "application/json",
                ...(key ? { authorization: "Bearer " + key } : {}),
                ...extraHeaders,
              },
              body: JSON.stringify(b),
            }
          : { headers: extraHeaders },
      ),
      env,
    );
    const v = await res.json();
    assert.equal(res.status, status, JSON.stringify(v));
    return v;
  }
  const email = "demo@example.com",
    url = "https://API.example.org:443/v1/",
    name = "a";
  await send("code", { email });
  await send("apply", { email, code, url, name });
  await send("apply", { email, code, url, name }, 400);
  await send("code", { email });
  await send(
    "apply",
    { email, code, url: "https://api.example.org/v1", name },
    409,
  );
  await send("admin", {}, 401, "no");
  await send("review", { id: 1, status: "approved" });
  const stations = await send("stations");
  assert.equal(stations.length, 1);
  assert.deepEqual(stations[0], {
    id: 1,
    name: "a",
    canonical_base_url: "https://api.example.org/v1",
  });
  const example = (t) => JSON.parse(readFileSync(`examples/${t}.json`));
  await send("import", example("suite"));
  await send("import", { ...example("official"), samples: ["wrong"] }, 400);
  await send("import", example("official"));
  await send("import", example("run"));
  await send("import", example("run"), 409);
  const lookedUp = await send("run?id=test-1");
  assert.equal(lookedUp.task_id, "test-1");
  assert.equal(lookedUp.grade, 50);
  await send("run?id=missing-run", null, 404);
  const { runs, official } = await send("data");
  assert.equal(runs.length, 1);
  assert.equal(runs[0].grade, 50);
  assert.equal(runs[0].known_tokens, 1773);
  assert.equal(runs[0].usage_count, 2);
  assert.equal(runs[0].failure_rate, 1 / 3);
  assert.equal(official[0].score, 90);

  // Frontend self-test API: rejects secrets/prompts, stores strictly sanitized telemetry separately from official runs
  const baseSelfTest = {
    id: "st-1",
    station_id: 1,
    station_name: "a",
    base_url: "https://api.example.org/v1",
    protocol: "chat",
    requested_model: "gpt-4o-mini",
    reported_model: "gpt-4o-mini-2024-07-18",
    suite_name: "quick-5",
    started_at: 1767000000,
    ended_at: 1767000010,
    score: 80,
    samples_total: 5,
    samples_passed: 4,
    requests: 5,
    truncations: 1,
    anomalies: 0,
    failures: 0,
    known_tokens: 640,
    usage_count: 5,
    avg_ttft_ms: 420,
    avg_latency_ms: 1120,
    avg_tps: 48.5,
    attempts: [
      {
        sample: "math-arith",
        outcome: "ok",
        finish_reason: "stop",
        score: 1,
        latency_ms: 950,
        ttft_ms: 380,
        input: 25,
        output: 4,
        total: 29,
        reported_model: "gpt-4o-mini-2024-07-18",
      },
    ],
  };
  // Unauthenticated self-test & quiz endpoints MUST be rejected with 401
  await send("selftest", baseSelfTest, 401, "");
  await send("quiz/start", { station_id: 1, model: "Model A", count: 10 }, 401, "");

  // Register user1 via email verification code & login
  await send("code", { email: "tester1@example.com" }, 200, "", { "cf-connecting-ip": "1.2.3.4" });
  const reg1 = await send(
    "auth/register",
    { email: "tester1@example.com", username: "测试员一号", password: "password123", code },
    200,
    "",
    { "cf-connecting-ip": "1.2.3.4" },
  );
  assert.ok(reg1.token);
  assert.equal(reg1.user.daily_remaining, 3);
  const u1Headers = { "x-user-token": reg1.token, "cf-connecting-ip": "1.2.3.4" };

  // Login works with correct password and rejects wrong password
  await send("auth/login", { email: "tester1@example.com", password: "wrong" }, 401, "");
  const loggedIn = await send("auth/login", { email: "tester1@example.com", password: "password123" }, 200, "");
  assert.ok(loggedIn.token);
  const meRes = await send("auth/me", null, 200, "", u1Headers);
  assert.equal(meRes.user.username, "测试员一号");

  await send("selftest", { ...baseSelfTest, api_key: "sk-secret123456" }, 400, "", u1Headers);
  await send(
    "selftest",
    { ...baseSelfTest, station_name: "sk-leakedkey123456" },
    400,
    "",
    u1Headers,
  );
  await send(
    "selftest",
    { ...baseSelfTest, attempts: [{ ...baseSelfTest.attempts[0], prompt: "secret" }] },
    400,
    "",
    u1Headers,
  );
  // Submission #1 for user1
  const st1Res = await send("selftest", baseSelfTest, 200, "", u1Headers);
  assert.equal(st1Res.quota.daily_used, 1);
  assert.equal(st1Res.quota.daily_remaining, 2);
  // Unapproved self-tests are NOT visible publicly until admin approves
  assert.equal((await send("selftests?page=1&page_size=10")).items.length, 0);
  const pendingAdmin = await send("admin/selftests", { page: 1, page_size: 10 });
  assert.equal(pendingAdmin.items.length, 1);
  assert.equal(pendingAdmin.pending_count, 1);
  assert.equal(pendingAdmin.items[0].status, "pending");
  assert.equal(pendingAdmin.items[0].submitter_name, "测试员一号");
  await send("admin/selftests/review", { id: "st-1", action: "approve" });
  const sts = await send("selftests?page=1&page_size=10");
  assert.equal(sts.items.length, 1);
  assert.equal(sts.total, 1);
  assert.equal(sts.items[0].id, "st-1");
  assert.equal(sts.items[0].score, 80);
  assert.equal(sts.items[0].avg_ttft_ms, 420);
  assert.equal(sts.items[0].attempts.length, 1);
  // Approve-only does NOT pollute official runs leaderboard
  assert.equal((await send("data")).runs.length, 1);

  // Full blind quiz flow: random draw (no answers leaked) -> blind submit (response discarded, enters pending) -> admin approve_promote merges directly into main leaderboard
  const bank = await send("quiz/bank");
  assert.ok(bank.total >= 30);

  // Start rejects API keys
  await send(
    "quiz/start",
    { station_id: 1, model: "Model A", count: 10, api_key: "sk-leak123456" },
    400,
    "",
    u1Headers,
  );
  const quiz = await send(
    "quiz/start",
    {
      station_id: 1,
      edition: "Standard 01",
      model: "Model A",
      datasets: ["gsm8k", "mmlu"],
      count: 10,
    },
    200,
    "",
    u1Headers,
  );
  assert.equal(quiz.questions.length, 10);
  // Blind check: answer & scorer MUST NOT be sent to browser
  assert.equal(quiz.questions[0].answer, undefined);
  assert.equal(quiz.questions[0].scorer, undefined);

  // Fetch ground truth via session slot mapping directly from DB only in test
  const sessRow = env.DB.prepare("SELECT sample_ids_json FROM quiz_sessions WHERE session_id=?")
    .bind(quiz.session_id)
    .first();
  const slots = JSON.parse(sessRow.sample_ids_json);
  // Stealth check: browser only saw opaque slot IDs q-01..q-10, never real private sample_ids or visibility
  assert.match(quiz.questions[0].sample_id, /^q-\d+$/);
  assert.equal(quiz.questions[0].visibility, undefined);
  const answerSlot = (slot) => {
    const gt =
      slot.scorer && slot.answer != null
        ? { answer: slot.answer, scorer: slot.scorer }
        : env.DB.prepare("SELECT answer,scorer FROM question_bank WHERE sample_id=?")
            .bind(slot.sample_id)
            .first();
    if (gt.scorer === "math_last_number") return `The answer is \\boxed{${gt.answer}}`;
    if (gt.scorer === "mcq_letter") return `Answer: ${gt.answer}`;
    if (gt.scorer === "ifeval_constraints") {
      const c = JSON.parse(gt.answer);
      if (c.json_keys) {
        const o = {};
        for (const k of c.json_keys) o[k] = (c.include || ["ok"]).join(" ");
        return JSON.stringify(o);
      }
      return '{"ok":true}';
    }
    return String(gt.answer);
  };
  const rightResp = answerSlot(slots[0]);

  // Reject partial cherry-picked submissions
  await send(
    "quiz/submit",
    {
      session_id: quiz.session_id,
      submissions: [
        {
          sample_id: quiz.questions[0].sample_id,
          response_text: rightResp,
          finish_reason: "stop",
          latency_ms: 800,
          ttft_ms: 210,
        },
      ],
    },
    400,
    "",
    u1Headers,
  );

  // Submission #2 for user1: full 10-question blind quiz (5 correct stop + 1 truncated + 4 wrong -> score 50)
  const fullSubs = slots.map((slot, idx) => {
    if (idx < 5) {
      return {
        sample_id: slot.slot_id,
        response_text: answerSlot(slot),
        finish_reason: "stop",
        latency_ms: 800,
        ttft_ms: 210,
        input: 40,
        output: 20,
        total: 60,
        reported_model: "Model A-proxy",
      };
    }
    if (idx === 5) {
      return {
        sample_id: slot.slot_id,
        response_text: "truncated text...",
        finish_reason: "length",
        latency_ms: 1200,
        ttft_ms: 300,
        input: 50,
        output: 512,
        total: 562,
        reported_model: "Model A-proxy",
      };
    }
    return {
      sample_id: slot.slot_id,
      response_text: "definitely wrong answer -999999 ZZZ",
      finish_reason: "stop",
      latency_ms: 600,
      ttft_ms: 180,
      input: 40,
      output: 20,
      total: 60,
      reported_model: "Model A-proxy",
    };
  });
  const subRes = await send(
    "quiz/submit",
    {
      session_id: quiz.session_id,
      started_at: 1767001000,
      ended_at: 1767001020,
      submissions: fullSubs,
    },
    200,
    "",
    u1Headers,
  );
  assert.equal(subRes.status, "pending");
  assert.equal(subRes.record.score, 50);
  assert.equal(subRes.record.truncations, 1);
  assert.equal(subRes.quota.daily_used, 2);
  // Response text must be discarded from stored record
  assert.equal(JSON.stringify(subRes.record).includes("truncated text"), false);

  // Replay of same session_id is blocked with 409
  await send(
    "quiz/submit",
    {
      session_id: quiz.session_id,
      submissions: fullSubs,
    },
    409,
    "",
    u1Headers,
  );

  // Before admin approval, NOT visible in public /selftests or main leaderboard /data
  assert.equal((await send("selftests?page=1&page_size=10")).items.length, 1);
  assert.equal((await send("data")).runs.length, 1);

  // Admin approves AND promotes directly into main leaderboard!
  const prom = await send("admin/selftests/review", {
    id: subRes.id,
    action: "approve_promote",
  });
  assert.equal(prom.promoted_task_id, subRes.id);

  // Now visible in BOTH paginated /selftests AND paginated /runs AND /data (with exact score 50)
  const stPage1 = await send("selftests?page=1&page_size=1");
  assert.equal(stPage1.total, 2);
  assert.equal(stPage1.total_pages, 2);
  assert.equal(stPage1.items.length, 1);
  const runsPage1 = await send("runs?edition=Standard+01&model=Model+A&page=1&page_size=1");
  assert.equal(runsPage1.total, 2);
  assert.equal(runsPage1.total_pages, 2);
  assert.equal(runsPage1.items.length, 1);

  const afterData = await send("data");
  assert.equal(afterData.runs.length, 2);
  const promotedRun = afterData.runs.find((r) => r.task_id === subRes.id);
  assert.ok(promotedRun);
  assert.equal(promotedRun.grade, 50);
  assert.equal(promotedRun.truncations, 1);
  assert.equal(promotedRun.known_tokens, 1102);

  // Test SHA-256 deduplicated question_bank import (public & private) + anti-cheat divergence detection
  const customItem = {
    dataset: "gsm8k",
    sample_id: "custom-dedupe-1",
    prompt: "What is 77 + 23? Put answer in \\boxed{...}.",
    scorer: "math_last_number",
    answer: "100",
  };
  const imp1 = await send("import", {
    type: "question_bank",
    visibility: "private",
    items: [customItem],
  });
  assert.equal(imp1.imported, 1);
  assert.equal(imp1.skipped_duplicates, 0);
  // Re-importing same content with a DIFFERENT sample_id must still be deduplicated by sha256!
  const imp2 = await send("import", {
    type: "question_bank",
    visibility: "private",
    items: [{ ...customItem, sample_id: "custom-dedupe-renamed" }],
  });
  assert.equal(imp2.imported, 0);
  assert.equal(imp2.skipped_duplicates, 1);
  // Tampered sha256 must be rejected
  await send(
    "import",
    {
      type: "question_bank",
      items: [{ ...customItem, sample_id: "bad-hash", sha256: "0".repeat(64) }],
    },
    400,
  );

  // Submission #3 for user1: simulate benchmark-cheating relay (100% public vs 0% private)
  const cheatQuiz = await send(
    "quiz/start",
    {
      station_id: 1,
      edition: "Standard 01",
      model: "Model A",
      datasets: ["gsm8k", "mmlu", "ceval", "arc"],
      count: 10,
    },
    200,
    "",
    u1Headers,
  );
  const cheatSlots = JSON.parse(
    env.DB.prepare("SELECT sample_ids_json FROM quiz_sessions WHERE session_id=?")
      .bind(cheatQuiz.session_id)
      .first().sample_ids_json,
  );
  assert.ok(cheatSlots.some((s) => s.visibility === "private"), "expected stealth private questions in draw");
  const cheatSubs = cheatSlots.map((slot) => {
    if (slot.visibility === "private") {
      return { sample_id: slot.slot_id, response_text: "", finish_reason: "length", latency_ms: 400 };
    }
    const q =
      slot.scorer && slot.answer != null
        ? { answer: slot.answer, scorer: slot.scorer }
        : env.DB.prepare("SELECT answer,scorer FROM question_bank WHERE sample_id=?").bind(slot.sample_id).first();
    let txt = String(q.answer);
    if (q.scorer === "math_last_number") txt = `\\boxed{${q.answer}}`;
    else if (q.scorer === "mcq_letter") txt = `Answer: ${q.answer}`;
    else if (q.scorer === "ifeval_constraints") {
      const sp = JSON.parse(q.answer);
      if (sp.json_equals) txt = JSON.stringify(sp.json_equals);
      else if (sp.json_valid) txt = '{"ok":true}';
      else if (sp.uppercase_only) txt = `THIS ${(sp.must_include || ["OK"]).join(" ")} ${sp.ends_with || "END"}`.toUpperCase();
      else if (sp.lowercase_only) txt = `${sp.starts_with || "ok:"} ${(sp.must_include || ["healthy"]).join(" ")} status check here ${sp.ends_with || ""}`.toLowerCase().trim();
      else if (sp.bullet_count) txt = Array.from({ length: sp.bullet_count }, (_, k) => `- item ${k + 1} ${(sp.must_include || []).join(" ")}`).join("\n");
      else txt = (sp.must_include || ["ok"]).join("\n");
    }
    return { sample_id: slot.slot_id, response_text: txt, finish_reason: "stop", latency_ms: 400 };
  });
  const cheatSubRes = await send(
    "quiz/submit",
    { session_id: cheatQuiz.session_id, submissions: cheatSubs },
    200,
    "",
    u1Headers,
  );
  assert.equal(cheatSubRes.quota.daily_used, 3);
  assert.equal(cheatSubRes.quota.daily_remaining, 0);
  // Submitter response MUST NOT leak private_score or anti_cheat_flag
  assert.equal(cheatSubRes.record.private_score, undefined);
  assert.equal(cheatSubRes.record.anti_cheat_flag, undefined);
  // Admin queue MUST see suspected_cheating warning and public vs private score gap
  const adminQueue = await send("admin/selftests", { status: "pending", page: 1, page_size: 10 });
  const flagged = adminQueue.items.find((r) => r.id === cheatSubRes.id);
  assert.ok(flagged);
  assert.equal(flagged.anti_cheat_flag, "suspected_cheating");
  assert.equal(flagged.private_score, 0);
  assert.ok(flagged.public_score >= 60);

  // Per-account daily quota: 4th attempt for user1 MUST be rejected with 429!
  await send("quiz/start", { station_id: 1, model: "Model A", count: 10 }, 429, "", u1Headers);
  await send("selftest", { ...baseSelfTest, id: "st-over-user" }, 429, "", u1Headers);

  // IP-level daily limit: register user2 from SAME IP (1.2.3.4); IP already used 3/5, so 2 more succeed and 3rd hits IP 429!
  await send("code", { email: "tester2@example.com" }, 200, "", { "cf-connecting-ip": "1.2.3.4" });
  const reg2 = await send(
    "auth/register",
    { email: "tester2@example.com", username: "测试员二号", password: "password123", code },
    200,
    "",
    { "cf-connecting-ip": "1.2.3.4" },
  );
  const u2Headers = { "x-user-token": reg2.token, "cf-connecting-ip": "1.2.3.4" };
  await send("selftest", { ...baseSelfTest, id: "st-u2-1" }, 200, "", u2Headers); // IP 4/5
  await send("selftest", { ...baseSelfTest, id: "st-u2-2" }, 200, "", u2Headers); // IP 5/5
  // 6th submission from same IP MUST be blocked with 429 even though user2 only used 2/3!
  await send("quiz/start", { station_id: 1, model: "Model A", count: 10 }, 429, "", u2Headers);
  await send("selftest", { ...baseSelfTest, id: "st-u2-3" }, 429, "", u2Headers);

  // Logout invalidates session token
  await send("auth/logout", {}, 200, "", u2Headers);
  assert.equal((await send("auth/me", null, 200, "", u2Headers)).user, null);

  // Strict privilege isolation: normal user token CANNOT access ANY admin endpoint
  await send("admin", {}, 401, "", u1Headers);
  await send("admin", {}, 401, reg1.token); // even if placed in Authorization: Bearer
  await send("review", { id: 1, status: "rejected" }, 401, "", u1Headers);
  await send("admin/selftests", {}, 401, "", u1Headers);
  await send("admin/selftests/review", { id: "st-1", action: "reject" }, 401, "", u1Headers);
  await send("import", { type: "question_bank", items: [customItem] }, 401, "", u1Headers);

  // Admin exemption: even from the ALREADY-EXHAUSTED IP (1.2.3.4, 5/5 used), admin has NO submission limit and NO IP limit!
  const adminSameIp = { "cf-connecting-ip": "1.2.3.4" };
  const adminMe = await send("auth/me", null, 200, "", {
    authorization: "Bearer demo",
    ...adminSameIp,
  });
  assert.equal(adminMe.user.is_admin, true);
  assert.equal(adminMe.user.role, "admin");
  assert.equal(adminMe.user.daily_limit, null);
  let lastAdminSession = "";
  for (let i = 1; i <= 4; i++) {
    const aq = await send(
      "quiz/start",
      { station_id: 1, edition: "Standard 01", model: "Model A", count: 10 },
      200,
      "demo",
      adminSameIp,
    );
    lastAdminSession = aq.session_id;
    const asub = await send(
      "quiz/submit",
      {
        session_id: aq.session_id,
        submissions: aq.questions.map((q) => ({ sample_id: q.sample_id, response_text: "ok", finish_reason: "stop" })),
      },
      200,
      "demo",
      adminSameIp,
    );
    assert.equal(asub.quota.daily_limit, null);
  }
  // Session isolation: normal user CANNOT submit an admin's open quiz session (and vice versa)
  const adminOpen = await send(
    "quiz/start",
    { station_id: 1, edition: "Standard 01", model: "Model A", count: 10 },
    200,
    "demo",
    adminSameIp,
  );
  // Register user3 on a fresh IP (9.9.9.9) to verify session isolation (403, not 429)
  await send("code", { email: "tester3@example.com" }, 200, "", { "cf-connecting-ip": "9.9.9.9" });
  const reg3 = await send(
    "auth/register",
    { email: "tester3@example.com", username: "测试员三号", password: "password123", code },
    200,
    "",
    { "cf-connecting-ip": "9.9.9.9" },
  );
  const u3Headers = { "x-user-token": reg3.token, "cf-connecting-ip": "9.9.9.9" };
  assert.equal(reg3.user.is_admin, false);
  await send(
    "quiz/submit",
    {
      session_id: adminOpen.session_id,
      submissions: adminOpen.questions.map((q) => ({ sample_id: q.sample_id, response_text: "ok", finish_reason: "stop" })),
    },
    403,
    "",
    u3Headers,
  );
  // Normal user CANNOT start or submit official baseline self-test (403)
  await send(
    "quiz/start",
    {
      as_official: true,
      base_url: "https://api.openai.com/v1",
      subscription_label: "伪造官方",
      edition: "Standard 01",
      model: "Model A",
      count: 10,
    },
    403,
    "",
    u3Headers,
  );
  const u3NormalQuiz = await send(
    "quiz/start",
    { station_id: 1, edition: "Standard 01", model: "Model A", count: 10 },
    200,
    "",
    u3Headers,
  );
  await send(
    "quiz/submit",
    {
      session_id: u3NormalQuiz.session_id,
      publish_official: true,
      subscription_label: "伪造官方",
      submissions: u3NormalQuiz.questions.map((q) => ({ sample_id: q.sample_id, response_text: "ok", finish_reason: "stop" })),
    },
    403,
    "",
    u3Headers,
  );

  // Admin CAN run self-test and publish directly as official baseline data!
  const officialBefore = (await send("data")).official.length;
  const offStart = await send(
    "quiz/start",
    {
      as_official: true,
      base_url: "https://api.openai.com/v1",
      subscription_label: "OpenAI 官方 API 实测",
      edition: "Standard 01",
      model: "gpt-4o-official",
      count: 10,
    },
    200,
    "demo",
    adminSameIp,
  );
  const offSub = await send(
    "quiz/submit",
    {
      session_id: offStart.session_id,
      publish_official: true,
      subscription_label: "OpenAI 官方 API 实测",
      edition: "Standard 01",
      target_model: "Model A",
      submissions: offStart.questions.map((q) => ({
        sample_id: q.sample_id,
        response_text: "42",
        finish_reason: "stop",
      })),
    },
    200,
    "demo",
    adminSameIp,
  );
  assert.equal(offSub.published_official, true);
  assert.equal(offSub.status, "approved");
  assert.equal(offSub.official.model, "Model A");
  assert.equal(offSub.official.subscription_label, "OpenAI 官方 API 实测");
  const dataAfterDirect = await send("data");
  const officialAfterDirect = dataAfterDirect.official;
  assert.equal(officialAfterDirect.length, officialBefore + 1);
  assert.equal(officialAfterDirect.at(-1).subscription_label, "OpenAI 官方 API 实测");
  assert.ok(dataAfterDirect.profiles?.official?.["Standard 01|Model A"]);
  assert.ok(dataAfterDirect.profiles.official["Standard 01|Model A"].stability);
  assert.deepEqual(dataAfterDirect.profiles.axes, ["gsm8k", "mmlu", "ceval", "arc", "ifeval"]);

  // Admin can also promote a pending self-test into official baseline via approve_official
  const offPendingStart = await send(
    "quiz/start",
    {
      as_official: true,
      base_url: "https://api.anthropic.com/v1",
      subscription_label: "Anthropic 官方直连",
      edition: "Standard 01",
      model: "Model A",
      count: 10,
    },
    200,
    "demo",
    adminSameIp,
  );
  const offPendingSub = await send(
    "quiz/submit",
    {
      session_id: offPendingStart.session_id,
      submissions: offPendingStart.questions.map((q) => ({ sample_id: q.sample_id, response_text: "ok", finish_reason: "stop" })),
    },
    200,
    "demo",
    adminSameIp,
  );
  assert.equal(offPendingSub.status, "pending");
  const revOfficial = await send("admin/selftests/review", {
    id: offPendingSub.id,
    action: "approve_official",
    subscription_label: "Anthropic 官方直连",
  });
  assert.equal(revOfficial.published_official, true);
  assert.equal((await send("data")).official.length, officialBefore + 2);

  // Normal user STILL blocked on exhausted IP (admin did not unlock user or bypass isolation)
  assert.ok(lastAdminSession);
  await send("quiz/start", { station_id: 1, model: "Model A", count: 10 }, 429, "", u1Headers);

  // Self-test allows HTTP URLs (local loopback, LAN IP, or explicit HTTP domain) even without localDemo,
  // while public station directory /apply remains strictly HTTPS-only.
  const localHttpStart = await send("quiz/start", {
    station_name: "Local Proxy",
    base_url: "http://127.0.0.1:8317/v1",
    protocol: "chat",
    edition: "Standard 01",
    model: "gemini-4-hydrogen",
    count: 10,
  });
  assert.equal(localHttpStart.base_url, "http://127.0.0.1:8317/v1");
  const lanHttpStart = await send("quiz/start", {
    station_name: "LAN Proxy",
    base_url: "http://192.168.1.25:8080/v1/",
    protocol: "chat",
    edition: "Standard 01",
    model: "gemini-4-hydrogen",
    count: 10,
  });
  assert.equal(lanHttpStart.base_url, "http://192.168.1.25:8080/v1");
  const domainHttpStart = await send("quiz/start", {
    station_name: "Plain HTTP Domain",
    base_url: "http://relay.example.com/v1",
    protocol: "chat",
    edition: "Standard 01",
    model: "gemini-4-hydrogen",
    count: 10,
  });
  assert.equal(domainHttpStart.base_url, "http://relay.example.com/v1");
  // Reject non-HTTP protocols and endpoint suffixes
  await send(
    "quiz/start",
    {
      station_name: "Bad",
      base_url: "http://127.0.0.1:8317/v1/chat/completions",
      model: "Model A",
      count: 10,
    },
    400,
  );

  // ── Multi-tier same-question paired evaluation & silent downgrade detection ──
  const mtStart = await send("quiz/start", {
    station_id: 1,
    station_name: "MultiTier Relay",
    base_url: "https://relay.example.com/v1",
    protocol: "chat",
    edition: "Standard 01",
    model: "gemini-4-hydrogen",
    count: 10,
    efforts: ["high", "low", "medium"],
    datasets: ["gsm8k", "mmlu", "ceval", "arc"],
  });
  assert.deepEqual(mtStart.efforts, ["low", "medium", "high"]);
  assert.equal(mtStart.questions.length, 10);
  // Scaled deadline for 10 questions x 3 tiers: 10*3*45 + 180 = 1530s
  assert.equal(mtStart.deadline_sec, 1530);

  const flatSubs = mtStart.questions.map((q) => ({
    sample_id: q.sample_id,
    response_text: "A",
    finish_reason: "stop",
    latency_ms: 420,
    ttft_ms: 120,
    input: 80,
    output: 90,
    total: 170,
    reported_model: "gemini-4-hydrogen",
  }));

  const mtSubmit = await send("quiz/submit", {
    session_id: mtStart.session_id,
    started_at: 2_000_000,
    ended_at: 2_000_120,
    tier_runs: [
      { effort: "low", mapping_mode: "param", submissions: flatSubs },
      { effort: "medium", mapping_mode: "param", submissions: flatSubs },
      { effort: "high", mapping_mode: "param", submissions: flatSubs },
    ],
  });
  assert.equal(mtSubmit.ok, true);
  assert.equal(mtSubmit.multi_tier, true);
  assert.equal(mtSubmit.results.length, 3);
  assert.deepEqual(
    mtSubmit.results.map((r) => r.record.requested_model),
    ["gemini-4-hydrogen~low", "gemini-4-hydrogen~medium", "gemini-4-hydrogen~high"],
  );
  assert.deepEqual(
    mtSubmit.results.map((r) => r.effort),
    ["low", "medium", "high"],
  );
  assert.equal(mtSubmit.tier_comparison?.tier_no_scaling_suspect, true);
  assert.equal(mtSubmit.tier_comparison?.out_ratio, 1);
  assert.equal(mtSubmit.tier_comparison?.latency_ratio, 1);
  const adminAfterMt = await send("admin/selftests", { page: 1, page_size: 20 });
  const highRec = adminAfterMt.items.find((x) => x.id === mtSubmit.results[2].id);
  assert.ok(highRec?.anti_cheat?.flags?.includes("tier_no_scaling_suspect"));

  // Replay protection still blocks a second submission of the same multi-tier session
  await send(
    "quiz/submit",
    {
      session_id: mtStart.session_id,
      tier_runs: [{ effort: "low", submissions: flatSubs }],
    },
    409,
  );

  // Official multi-tier self-test publishes all tiers to manual_baselines with distinct model~effort keys
  const offBeforeMt = (await send("data")).official.length;
  const offMtStart = await send("quiz/start", {
    as_official: true,
    station_name: "Google 官方直连",
    base_url: "https://generativelanguage.googleapis.com/v1beta/openai",
    protocol: "chat",
    edition: "Standard 01",
    model: "gemini-4-neon",
    count: 10,
    efforts: ["low", "xhigh"],
    datasets: ["gsm8k", "mmlu", "ceval", "arc"],
  });
  const offMtSubmit = await send("quiz/submit", {
    session_id: offMtStart.session_id,
    publish_official: true,
    subscription_label: "Google 官方直连",
    edition: "Standard 01",
    target_model: "gemini-4-neon",
    tier_runs: [
      {
        effort: "low",
        mapping_mode: "param",
        submissions: offMtStart.questions.map((q) => ({
          sample_id: q.sample_id,
          response_text: "A",
          finish_reason: "stop",
          latency_ms: 400,
          output: 120,
          total: 200,
        })),
      },
      {
        effort: "xhigh",
        mapping_mode: "param",
        submissions: offMtStart.questions.map((q) => ({
          sample_id: q.sample_id,
          response_text: "A",
          finish_reason: "stop",
          latency_ms: 2800,
          output: 1600,
          total: 1700,
        })),
      },
    ],
  });
  assert.equal(offMtSubmit.published_official, true);
  assert.equal(offMtSubmit.tier_comparison?.tier_no_scaling_suspect, false);
  const offListAfter = (await send("data")).official;
  assert.equal(offListAfter.length, offBeforeMt + 2);
  assert.ok(offListAfter.some((o) => o.model === "gemini-4-neon~low"));
  assert.ok(offListAfter.some((o) => o.model === "gemini-4-neon~xhigh"));

  // Legacy SQLite table migration: drop UNIQUE(session_id) losslessly while preserving existing rows
  const { DatabaseSync } = await import("node:sqlite");
  const legacyPath = `/tmp/rb-legacy-mig-${Date.now()}.sqlite`;
  const rawLegacy = new DatabaseSync(legacyPath);
  rawLegacy.exec(`
    CREATE TABLE stations (id INTEGER PRIMARY KEY);
    CREATE TABLE self_tests (
      id TEXT PRIMARY KEY,
      session_id TEXT UNIQUE,
      station_id INTEGER,
      station_name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      protocol TEXT NOT NULL,
      edition TEXT NOT NULL,
      requested_model TEXT NOT NULL,
      reported_model TEXT,
      suite_name TEXT NOT NULL,
      samples_total INTEGER NOT NULL,
      samples_passed INTEGER NOT NULL,
      requests INTEGER NOT NULL,
      score REAL NOT NULL,
      truncations INTEGER NOT NULL DEFAULT 0,
      anomalies INTEGER NOT NULL DEFAULT 0,
      failures INTEGER NOT NULL DEFAULT 0,
      avg_ttft_ms INTEGER,
      avg_latency_ms INTEGER,
      avg_tps REAL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER NOT NULL,
      attempts_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      reviewed_at INTEGER,
      promoted_task_id TEXT,
      created_at INTEGER NOT NULL
    );
    INSERT INTO self_tests (
      id, session_id, station_name, base_url, protocol, edition, requested_model,
      suite_name, samples_total, samples_passed, requests, score, started_at, ended_at, attempts_json, status, created_at
    ) VALUES (
      'st-legacy-1', 'sess-legacy', 'Legacy Station', 'https://legacy.example.com/v1', 'chat',
      'Standard 01', 'gpt-legacy', 'evalscope-blind', 10, 8, 10, 80, 1000, 1010, '[]', 'approved', 1010
    );
  `);
  rawLegacy.close();
  const migratedDb = database(legacyPath);
  const existingRow = await migratedDb.prepare("SELECT id, requested_model FROM self_tests WHERE id='st-legacy-1'").first();
  assert.equal(existingRow?.requested_model, "gpt-legacy");
  await migratedDb
    .prepare(
      `INSERT INTO quiz_sessions (
        session_id, station_name, base_url, protocol, edition, model, datasets_json, sample_ids_json, created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind("sess-shared", "S", "https://s.test/v1", "chat", "E", "m", "[]", "[]", 1000, 2000)
    .run();
  // Insert two multi-tier rows sharing the same session_id on the migrated DB
  await migratedDb
    .prepare(
      `INSERT INTO self_tests (
        id, session_id, station_name, base_url, protocol, edition, requested_model, effort,
        suite_name, samples_total, samples_passed, requests, score, started_at, ended_at, attempts_json, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind("st-mt-1", "sess-shared", "S", "https://s.test/v1", "chat", "E", "m~low", "low", "evalscope-blind", 10, 8, 10, 80, 1000, 1010, "[]", "pending", 1010)
    .run();
  await migratedDb
    .prepare(
      `INSERT INTO self_tests (
        id, session_id, station_name, base_url, protocol, edition, requested_model, effort,
        suite_name, samples_total, samples_passed, requests, score, started_at, ended_at, attempts_json, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind("st-mt-2", "sess-shared", "S", "https://s.test/v1", "chat", "E", "m~high", "high", "evalscope-blind", 10, 9, 10, 90, 1000, 1020, "[]", "pending", 1020)
    .run();
  const sharedCount = await migratedDb.prepare("SELECT COUNT(*) AS c FROM self_tests WHERE session_id='sess-shared'").first();
  assert.equal(sharedCount.c, 2);
  rmSync(legacyPath, { force: true });

  // Question bank replace mode: replaces ONLY matching visibility atomically while preserving the other visibility
  const privCountBefore = (await send("quiz/bank")).private_count;
  const repRes = await send("import", {
    type: "question_bank",
    visibility: "public",
    replace: true,
    items: [
      {
        dataset: "gsm8k",
        sample_id: "rep#math#01",
        prompt: "Compute 7 * 8.",
        scorer: "math_last_number",
        answer: "56",
        meta: { source: "test" },
      },
      {
        dataset: "arc",
        sample_id: "rep#arc#01",
        prompt: "Pick A.\nA. yes\nB. no\nC. maybe\nD. none",
        scorer: "mcq_letter",
        answer: "A",
        meta: { choices: "ABCD" },
      },
    ],
  });
  assert.equal(repRes.replaced, true);
  assert.ok(repRes.deleted_old > 0);
  assert.equal(repRes.imported, 2);
  const bankAfterRep = await send("quiz/bank");
  assert.equal(bankAfterRep.total, 2);
  assert.equal(bankAfterRep.private_count, privCountBefore);

  // Admin run deletion & 30-day window cutoff
  await send("admin/runs", { page: 1 }, 401, "", u1Headers);
  await send("admin/runs/delete", { type: "older_than", days: 30 }, 401, "", u1Headers);

  const runsBeforeDel = await send("admin/runs", { page: 1, page_size: 50 });
  assert.ok(runsBeforeDel.total >= 2);
  assert.ok(runsBeforeDel.older_than_30d_runs >= 1);

  // ?window=30d hides runs older than 30 days
  const windowedData = await send("data?window=30d");
  assert.equal(windowedData.window_days, 30);
  assert.ok(windowedData.hidden_older_runs >= 1);

  // Import a fresh recent run (within 1 day) so we verify older_than=30 preserves recent runs!
  const nowSec = Math.floor(Date.now() / 1000);
  const baseRun = example("run");
  await send("import", {
    ...baseRun,
    id: "recent-run-keep",
    start: nowSec - 300,
    end: nowSec - 60,
    attempts: baseRun.attempts.map((a, idx) => ({ ...a, time: nowSec - 200 + idx * 10 })),
  });

  // Delete single official baseline
  const offBeforeSingleDel = (await send("data")).official;
  const targetOff = offBeforeSingleDel[0];
  const delOffRes = await send("admin/runs/delete", { type: "official", id: targetOff.id });
  assert.equal(delOffRes.deleted, 1);
  assert.equal((await send("data")).official.length, offBeforeSingleDel.length - 1);

  // Delete single promoted self-test with cascade
  const stBeforeDel = await send("admin/selftests", { page: 1, page_size: 50 });
  const targetSt = stBeforeDel.items[0];
  const delStRes = await send("admin/runs/delete", { type: "selftest", id: targetSt.id, cascade: true });
  assert.equal(delStRes.deleted, 1);

  // Batch delete all records older than 30 days -> old runs removed, recent-run-keep preserved!
  const pruneRes = await send("admin/runs/delete", {
    type: "older_than",
    days: 30,
    include_official: true,
    include_selftests: true,
  });
  assert.ok(pruneRes.deleted_runs >= 1);
  const runsAfterPrune = (await send("data")).runs;
  assert.ok(runsAfterPrune.some((r) => r.task_id === "recent-run-keep"));
  assert.ok(runsAfterPrune.every((r) => r.ended_at >= nowSec - 30 * 86400));

  // Delete the remaining single run by task_id
  const delSingleRun = await send("admin/runs/delete", { type: "run", task_id: "recent-run-keep" });
  assert.equal(delSingleRun.deleted, 1);
  assert.ok(!(await send("data")).runs.some((r) => r.task_id === "recent-run-keep"));

  // Admin direct station creation (with URL and multiple linkless stations) & update & linkless /apply
  await send("admin/stations", { name: "Unauthorized" }, 401, "", u1Headers);
  const directWithUrl = await send("admin/stations", {
    name: "直录带链中转站",
    url: "https://direct.example.org/v1/",
  });
  assert.equal(directWithUrl.ok, true);
  assert.equal(directWithUrl.station.canonical_base_url, "https://direct.example.org/v1");
  assert.equal(directWithUrl.station.status, "approved");

  // Two distinct linkless stations must both succeed without UNIQUE collision and expose empty URL publicly
  const noLink1 = await send("admin/stations", { name: "无链中转站 A", url: "" });
  const noLink2 = await send("admin/stations", { name: "无链中转站 B" });
  assert.equal(noLink1.station.canonical_base_url, "");
  assert.equal(noLink2.station.canonical_base_url, "");
  // Duplicate linkless station name is rejected with 409
  await send("admin/stations", { name: "无链中转站 A", url: "" }, 409);

  // Public /stations & /data expose empty string (never internal nolink:// sentinel)
  const pubStations = await send("stations");
  const foundNoLink1 = pubStations.find((s) => s.id === noLink1.station.id);
  assert.ok(foundNoLink1);
  assert.equal(foundNoLink1.canonical_base_url, "");

  // /quiz/start bound to a linkless approved station uses the caller's provided base_url
  const linklessQuiz = await send("quiz/start", {
    station_id: noLink1.station.id,
    base_url: "http://127.0.0.1:8317/v1",
    protocol: "chat",
    edition: "Standard 01",
    model: "gemini-4-hydrogen",
    count: 10,
  });
  assert.equal(linklessQuiz.station_id, noLink1.station.id);
  assert.equal(linklessQuiz.station_name, "无链中转站 A");
  assert.equal(linklessQuiz.base_url, "http://127.0.0.1:8317/v1");

  // Admin can update station name and clear/add URL
  const clearedUrl = await send("admin/stations/update", {
    id: directWithUrl.station.id,
    name: "直录改无链站",
    url: "",
  });
  assert.equal(clearedUrl.station.name, "直录改无链站");
  assert.equal(clearedUrl.station.canonical_base_url, "");
  const addedUrl = await send("admin/stations/update", {
    id: noLink2.station.id,
    url: "https://added-later.example.org/v1",
  });
  assert.equal(addedUrl.station.canonical_base_url, "https://added-later.example.org/v1");

  // Public /apply also allows optional (empty) URL
  await send("code", { email: "nolink@example.org" });
  const nlCode = code;
  await send("apply", {
    email: "nolink@example.org",
    code: nlCode,
    name: "公开申请无链站",
    url: "",
  });
  const adminListAfterApply = await send("admin", {});
  const appliedNl = adminListAfterApply.find((s) => s.name === "公开申请无链站");
  assert.ok(appliedNl);
  assert.equal(appliedNl.canonical_base_url, "");
  assert.equal(appliedNl.status, "pending");

  // Admin relay station self-test with target_model alias (different from requested_model sent to relay)
  const aliasStart = await send("quiz/start", {
    station_id: noLink1.station.id,
    base_url: "http://127.0.0.1:8317/v1",
    protocol: "chat",
    edition: "Standard 01",
    model: "vendor/deepseek-v4.1-flash-2026",
    count: 10,
    efforts: ["low", "high"],
  });
  const aliasSubmit = await send("quiz/submit", {
    session_id: aliasStart.session_id,
    target_model: "deepseek-v4.1-flash",
    tier_runs: [
      {
        effort: "low",
        mapping_mode: "param",
        submissions: aliasStart.questions.map((q) => ({
          sample_id: q.sample_id,
          response_text: "A",
          finish_reason: "stop",
          latency_ms: 400,
          output: 120,
          total: 200,
        })),
      },
      {
        effort: "high",
        mapping_mode: "param",
        submissions: aliasStart.questions.map((q) => ({
          sample_id: q.sample_id,
          response_text: "A",
          finish_reason: "stop",
          latency_ms: 1400,
          output: 800,
          total: 900,
        })),
      },
    ],
  });
  assert.equal(aliasSubmit.results.length, 2);
  assert.equal(aliasSubmit.results[0].record.requested_model, "deepseek-v4.1-flash~low");
  assert.equal(aliasSubmit.results[1].record.requested_model, "deepseek-v4.1-flash~high");
  // Promote aliased relay self-test to leaderboard & verify runs uses canonical target_model
  await send("admin/selftests/review", {
    id: aliasSubmit.results[0].id,
    action: "approve_promote",
  });
  const runsAfterAlias = (await send("data")).runs;
  assert.ok(
    runsAfterAlias.some(
      (r) => r.station_id === noLink1.station.id && r.model === "deepseek-v4.1-flash~low",
    ),
  );
  // Also verify admin can override model name during review
  await send("admin/selftests/review", {
    id: aliasSubmit.results[1].id,
    action: "approve_promote",
    model: "deepseek-v4.1-flash-override~high",
  });
  const runsAfterOverride = (await send("data")).runs;
  assert.ok(
    runsAfterOverride.some(
      (r) =>
        r.station_id === noLink1.station.id &&
        r.model === "deepseek-v4.1-flash-override~high",
    ),
  );
});
