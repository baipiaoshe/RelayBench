import test from "node:test";
import assert from "node:assert/strict";
import {
  ABANDON_LOCK_24H,
  buildMerkleTree,
  computeSessionDeadlineSec,
  generateDynamicProbe,
  generateMultiTurnSplitProbe,
  getMerkleProof,
  permuteMcqQuestion,
  verifyMerkleProof,
} from "./anticheat.js";
import { classifyAndScoreAttempt } from "./scorers.js";
import { database } from "../db.js";
import { api } from "./api.js";

test("Merkle Tree 支持构建、单叶 O(log N) 举证与防篡改校验", async () => {
  const leaves = ["q-01|ok|1", "q-02|ok|0", "q-03|truncated|0", "q-04|ok|1", "q-05|ok|1"];
  const tree = await buildMerkleTree(leaves);
  assert.equal(tree.root.length, 64);

  for (let i = 0; i < leaves.length; i++) {
    const proof = getMerkleProof(tree, i);
    assert.ok(proof.length >= 2);
    assert.equal(await verifyMerkleProof(leaves[i], proof, tree.root), true);
    assert.equal(await verifyMerkleProof(leaves[i] + "|tampered", proof, tree.root), false);
  }
});

test("动态弃考时限、选择题选项重排、参数化动态题与多轮拆分探针", () => {
  assert.equal(computeSessionDeadlineSec(10), 630);
  assert.equal(computeSessionDeadlineSec(20), 1080);
  assert.equal(computeSessionDeadlineSec(30), 1530);
  assert.equal(computeSessionDeadlineSec(50), 2400);

  // MCQ option permutation remaps correct letter faithfully
  const mcq = "地球绕太阳公转一周大约需要多久？\nA. 24小时\nB. 30天\nC. 365天\nD. 7天\n请选出正确答案。";
  const perm = permuteMcqQuestion(mcq, "C", (n) => n - 1);
  assert.equal(perm.permuted, true);
  assert.match(perm.prompt, new RegExp(`${perm.answer}\\.\\s+365天`));

  // Positional reference options ("以上都是" / "All of the above") MUST NOT be shuffled
  const noShuffle = permuteMcqQuestion(
    "下列哪些属于操作系统功能？\nA. 进程调度\nB. 内存管理\nC. 文件系统\nD. 以上都是",
    "D",
  );
  assert.equal(noShuffle.permuted, false);
  assert.equal(noShuffle.answer, "D");

  // Parametric dynamic probes grade cleanly against scorers.js
  for (const ds of ["gsm8k", "arc", "ifeval"]) {
    const probe = generateDynamicProbe(ds);
    assert.equal(probe.probe_kind, "dynamic");
    let resp = `\\boxed{${probe.answer}}`;
    if (ds === "ifeval") {
      const c = JSON.parse(probe.answer);
      const obj = {};
      for (const k of c.json_keys) obj[k] = `内容说明包含${c.include[0]}`;
      resp = JSON.stringify(obj);
    }
    const graded = classifyAndScoreAttempt({
      finish_reason: "stop",
      error: null,
      response_text: resp,
      question: probe,
    });
    assert.equal(graded.outcome, "ok");
    assert.equal(graded.score, 1);
  }

  // Multi-turn split probe generates 3 turns and grades cleanly
  const mt = generateMultiTurnSplitProbe();
  assert.equal(mt.probe_kind, "multiturn_split");
  assert.equal(mt.turns.length, 3);
  const mtGraded = classifyAndScoreAttempt({
    finish_reason: "stop",
    error: null,
    response_text: `最终计算结果为 \\boxed{${mt.answer}}`,
    question: mt,
  });
  assert.equal(mtGraded.outcome, "ok");
  assert.equal(mtGraded.score, 1);
});

test("端到端防作弊：题库 Merkle 根、并发防爬、弃考超时冷却、多轮拆分与单题 Merkle 举证", async () => {
  let code = "";
  const env = {
    DB: database(),
    ADMIN_TOKEN: "secret-admin",
    CODE_SECRET: "secret-code",
    USER_DAILY_SUBMIT_LIMIT: "10",
    IP_DAILY_SUBMIT_LIMIT: "20",
    mail: (c) => (code = c),
  };
  const send = async (p, b = null, status = 200, headers = {}) => {
    const res = await api(
      new Request(
        "http://localhost/" + p,
        b
          ? {
              method: "POST",
              headers: { "content-type": "application/json", ...headers },
              body: JSON.stringify(b),
            }
          : { headers },
      ),
      env,
    );
    const json = await res.json();
    assert.equal(res.status, status, JSON.stringify(json));
    return json;
  };
  const adminHdr = { authorization: "Bearer secret-admin" };

  // Seed approved station + user
  await send("code", { email: "s@example.com" });
  await send("apply", { email: "s@example.com", code, url: "https://relay.example.com/v1", name: "测试站" });
  await send("review", { id: 1, status: "approved" }, 200, adminHdr);
  await send("code", { email: "u@example.com" });
  const reg = await send("auth/register", {
    email: "u@example.com",
    username: "防作弊测试员",
    password: "password123",
    code,
  });
  const userHdr = { "x-user-token": reg.token, "cf-connecting-ip": "8.8.4.4" };

  // 1) GET /quiz/bank returns public & private Merkle roots + abandon policy
  const bank = await send("quiz/bank");
  assert.equal(bank.public_merkle_root.length, 64);
  assert.equal(bank.private_merkle_root.length, 64);
  assert.equal(bank.min_count, 10);
  assert.equal(bank.max_count, 50);
  assert.equal(bank.abandon_policy.lock_24h, ABANDON_LOCK_24H);

  // Enforce backend 10-50 question count bounds
  await send("quiz/start", { station_id: 1, edition: "Standard 01", model: "Model X", count: 9 }, 400, userHdr);
  await send("quiz/start", { station_id: 1, edition: "Standard 01", model: "Model X", count: 51 }, 400, userHdr);
  const maxDraw = await send(
    "quiz/start",
    { station_id: 1, edition: "Standard 01", model: "Model X", count: 50 },
    200,
    adminHdr,
  );
  assert.equal(maxDraw.questions.length, 50);
  assert.equal(maxDraw.deadline_sec, 2400);

  // 2) Start 10-question quiz: includes Merkle root, 630s deadline, dynamic + 3-turn split probe
  const q1 = await send(
    "quiz/start",
    {
      station_id: 1,
      edition: "Standard 01",
      model: "Model X",
      datasets: ["gsm8k", "mmlu", "ceval", "arc"],
      count: 10,
    },
    200,
    userHdr,
  );
  assert.equal(q1.merkle_root.length, 64);
  assert.equal(q1.deadline_sec, 630);
  assert.equal(q1.questions.length, 10);
  assert.ok(q1.questions.some((q) => Array.isArray(q.turns) && q.turns.length === 3));

  // 3) Concurrent unsubmitted session blocked with 409 (prevents scraping)
  await send(
    "quiz/start",
    { station_id: 1, edition: "Standard 01", model: "Model X", count: 10 },
    409,
    userHdr,
  );

  // 4) Simulate submitting q1 where single-turn passes but multi-turn split fails -> flags context_truncation_suspect!
  const q1Slots = JSON.parse(
    env.DB.prepare("SELECT sample_ids_json FROM quiz_sessions WHERE session_id=?")
      .bind(q1.session_id)
      .first().sample_ids_json,
  );
  const subs = q1Slots.map((slot) => {
    if (slot.probe_kind === "multiturn_split") {
      return { sample_id: slot.slot_id, response_text: "\\boxed{-999999}", finish_reason: "stop", latency_ms: 500 };
    }
    let ansTxt = `\\boxed{${slot.answer}}`;
    if (slot.scorer === "mcq_letter") ansTxt = `Answer: ${slot.answer}`;
    else if (slot.scorer === "ifeval_constraints") {
      const c = JSON.parse(slot.answer);
      if (c.json_keys) {
        const o = {};
        for (const k of c.json_keys) o[k] = (c.include || ["ok"]).join(" ");
        ansTxt = JSON.stringify(o);
      } else {
        ansTxt = '{"ok":true}';
      }
    }
    return { sample_id: slot.slot_id, response_text: ansTxt, finish_reason: "stop", latency_ms: 500 };
  });
  const subRes = await send(
    "quiz/submit",
    { session_id: q1.session_id, submissions: subs },
    200,
    userHdr,
  );
  assert.equal(subRes.merkle_root.length, 64);

  // Admin can inspect anti-cheat detail AND verify Merkle Proof for every leaf
  const queue = await send("admin/selftests", { page: 1, page_size: 10 }, 200, adminHdr);
  const rec = queue.items.find((x) => x.id === subRes.id);
  assert.ok(rec.anti_cheat.flags.includes("context_truncation_suspect"));
  const proofRes = await send("admin/merkle-proof", { id: subRes.id, slot_index: 2 }, 200, adminHdr);
  assert.equal(proofRes.verified, true);
  assert.equal(proofRes.result_merkle_root, subRes.merkle_root);

  // 5) Simulate 3 expired unsubmitted sessions (弃考) in 24h -> 4th draw locked with 429!
  const nowSec = Math.floor(Date.now() / 1000);
  for (let i = 1; i <= ABANDON_LOCK_24H; i++) {
    env.DB.prepare(
      `INSERT INTO quiz_sessions(session_id,user_id,station_id,station_name,base_url,protocol,edition,model,datasets_json,sample_ids_json,merkle_root,created_at,expires_at,submitted_at)
       VALUES(?,?,1,'测试站','https://relay.example.com/v1','chat','Standard 01','Model X','["gsm8k"]','[]','root',?,?,NULL)`,
    )
      .bind(`qz-ab-${i}`, reg.user.id, nowSec - 600 * i, nowSec - 10 * i)
      .run();
  }
  await send(
    "quiz/start",
    { station_id: 1, edition: "Standard 01", model: "Model X", count: 10 },
    429,
    userHdr,
  );
  // Admin remains completely exempt from abandonment lock & concurrent cap
  await send(
    "quiz/start",
    { station_id: 1, edition: "Standard 01", model: "Model X", count: 10 },
    200,
    adminHdr,
  );
});
