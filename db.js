import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { existsSync, readFileSync } from "node:fs";

function questionSha256(dataset, prompt, scorer, answer) {
  const ansStr = typeof answer === "string" ? answer : JSON.stringify(answer);
  return createHash("sha256")
    .update(`${String(dataset).trim()}\0${String(prompt).trim()}\0${String(scorer).trim()}\0${ansStr}`)
    .digest("hex");
}

function ensureQuizTables(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id INTEGER PRIMARY KEY,
      email TEXT NOT NULL UNIQUE COLLATE NOCASE,
      username TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS user_sessions (
      token_hash TEXT PRIMARY KEY NOT NULL,
      user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS quiz_samples (
      edition TEXT NOT NULL,
      model TEXT NOT NULL,
      sample_id TEXT NOT NULL,
      PRIMARY KEY(edition, model, sample_id)
    );
    CREATE TABLE IF NOT EXISTS question_bank (
      sample_id TEXT PRIMARY KEY NOT NULL,
      dataset TEXT NOT NULL,
      visibility TEXT NOT NULL DEFAULT 'public' CHECK(visibility IN ('public','private')),
      sha256 TEXT NOT NULL UNIQUE,
      prompt TEXT NOT NULL,
      scorer TEXT NOT NULL CHECK(scorer IN ('mcq_letter','math_last_number','ifeval_constraints','exact_match','regex_match')),
      answer TEXT NOT NULL,
      meta_json TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL DEFAULT (unixepoch())
    );
    CREATE TABLE IF NOT EXISTS quiz_sessions (
      session_id TEXT PRIMARY KEY NOT NULL,
      user_id INTEGER REFERENCES users(id),
      station_id INTEGER REFERENCES stations,
      station_name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      protocol TEXT NOT NULL CHECK(protocol IN ('chat','responses','anthropic')),
      edition TEXT NOT NULL,
      model TEXT NOT NULL,
      datasets_json TEXT NOT NULL,
      sample_ids_json TEXT NOT NULL,
      efforts_json TEXT,
      merkle_root TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      expires_at INTEGER NOT NULL,
      submitted_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS self_tests (
      id TEXT PRIMARY KEY NOT NULL,
      session_id TEXT REFERENCES quiz_sessions(session_id),
      effort TEXT,
      user_id INTEGER REFERENCES users(id),
      submitter_ip_hash TEXT,
      station_id INTEGER REFERENCES stations,
      station_name TEXT NOT NULL,
      base_url TEXT NOT NULL,
      protocol TEXT NOT NULL CHECK(protocol IN ('chat','responses','anthropic')),
      edition TEXT,
      requested_model TEXT NOT NULL,
      reported_model TEXT,
      suite_name TEXT NOT NULL,
      started_at INTEGER NOT NULL,
      ended_at INTEGER NOT NULL,
      score REAL NOT NULL CHECK(score BETWEEN 0 AND 100),
      public_score REAL CHECK(public_score BETWEEN 0 AND 100),
      private_score REAL CHECK(private_score BETWEEN 0 AND 100),
      private_total INTEGER NOT NULL DEFAULT 0 CHECK(private_total >= 0),
      anti_cheat_flag TEXT NOT NULL DEFAULT 'normal' CHECK(anti_cheat_flag IN ('normal','suspected_cheating','high_abandon','no_private')),
      merkle_root TEXT,
      anti_cheat_json TEXT,
      samples_total INTEGER NOT NULL CHECK(samples_total BETWEEN 1 AND 100),
      samples_passed INTEGER NOT NULL CHECK(samples_passed BETWEEN 0 AND 100),
      requests INTEGER NOT NULL CHECK(requests BETWEEN 1 AND 300),
      truncations INTEGER NOT NULL DEFAULT 0 CHECK(truncations >= 0),
      anomalies INTEGER NOT NULL DEFAULT 0 CHECK(anomalies >= 0),
      failures INTEGER NOT NULL DEFAULT 0 CHECK(failures >= 0),
      known_tokens INTEGER CHECK(known_tokens >= 0),
      usage_count INTEGER NOT NULL DEFAULT 0 CHECK(usage_count >= 0),
      avg_ttft_ms INTEGER CHECK(avg_ttft_ms >= 0),
      avg_latency_ms INTEGER CHECK(avg_latency_ms >= 0),
      avg_tps REAL CHECK(avg_tps >= 0),
      attempts_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
      reviewed_at INTEGER,
      promoted_task_id TEXT,
      created_at INTEGER NOT NULL DEFAULT (unixepoch()),
      CHECK(ended_at >= started_at)
    );
  `);

  const qbCols = new Set(db.prepare("PRAGMA table_info(question_bank)").all().map((r) => r.name));
  if (!qbCols.has("visibility"))
    db.exec("ALTER TABLE question_bank ADD COLUMN visibility TEXT NOT NULL DEFAULT 'public'");
  if (!qbCols.has("sha256"))
    db.exec("ALTER TABLE question_bank ADD COLUMN sha256 TEXT");

  const qsCols = new Set(db.prepare("PRAGMA table_info(quiz_sessions)").all().map((r) => r.name));
  if (!qsCols.has("user_id")) db.exec("ALTER TABLE quiz_sessions ADD COLUMN user_id INTEGER");
  if (!qsCols.has("efforts_json")) db.exec("ALTER TABLE quiz_sessions ADD COLUMN efforts_json TEXT");
  if (!qsCols.has("merkle_root")) db.exec("ALTER TABLE quiz_sessions ADD COLUMN merkle_root TEXT");

  const stCols = new Set(db.prepare("PRAGMA table_info(self_tests)").all().map((r) => r.name));
  if (!stCols.has("session_id")) db.exec("ALTER TABLE self_tests ADD COLUMN session_id TEXT");
  if (!stCols.has("effort")) db.exec("ALTER TABLE self_tests ADD COLUMN effort TEXT");
  if (!stCols.has("user_id")) db.exec("ALTER TABLE self_tests ADD COLUMN user_id INTEGER");
  if (!stCols.has("submitter_ip_hash"))
    db.exec("ALTER TABLE self_tests ADD COLUMN submitter_ip_hash TEXT");
  if (!stCols.has("edition")) db.exec("ALTER TABLE self_tests ADD COLUMN edition TEXT");
  if (!stCols.has("public_score")) db.exec("ALTER TABLE self_tests ADD COLUMN public_score REAL");
  if (!stCols.has("private_score")) db.exec("ALTER TABLE self_tests ADD COLUMN private_score REAL");
  if (!stCols.has("private_total"))
    db.exec("ALTER TABLE self_tests ADD COLUMN private_total INTEGER NOT NULL DEFAULT 0");
  if (!stCols.has("anti_cheat_flag"))
    db.exec("ALTER TABLE self_tests ADD COLUMN anti_cheat_flag TEXT NOT NULL DEFAULT 'normal'");
  if (!stCols.has("merkle_root"))
    db.exec("ALTER TABLE self_tests ADD COLUMN merkle_root TEXT");
  if (!stCols.has("anti_cheat_json"))
    db.exec("ALTER TABLE self_tests ADD COLUMN anti_cheat_json TEXT");
  if (!stCols.has("status"))
    db.exec("ALTER TABLE self_tests ADD COLUMN status TEXT NOT NULL DEFAULT 'pending'");
  if (!stCols.has("reviewed_at")) db.exec("ALTER TABLE self_tests ADD COLUMN reviewed_at INTEGER");
  if (!stCols.has("promoted_task_id"))
    db.exec("ALTER TABLE self_tests ADD COLUMN promoted_task_id TEXT");

  // Lossless upgrade for existing SQLite files where self_tests.session_id had UNIQUE constraint
  const stIndexes = db.prepare("PRAGMA index_list(self_tests)").all();
  const hasUniqueSessionId = stIndexes.some((idx) => {
    if (!idx.unique) return false;
    const cols = db.prepare(`PRAGMA index_info("${idx.name.replace(/"/g, '""')}")`).all();
    return cols.length === 1 && cols[0].name === "session_id";
  });
  if (hasUniqueSessionId) {
    const colList = db
      .prepare("PRAGMA table_info(self_tests)")
      .all()
      .map((c) => c.name);
    const colsCsv = colList.join(",");
    db.exec("PRAGMA foreign_keys = OFF; BEGIN IMMEDIATE;");
    try {
      db.exec(`
        CREATE TABLE self_tests_v2 (
          id TEXT PRIMARY KEY NOT NULL,
          session_id TEXT REFERENCES quiz_sessions(session_id),
          effort TEXT,
          user_id INTEGER REFERENCES users(id),
          submitter_ip_hash TEXT,
          station_id INTEGER REFERENCES stations,
          station_name TEXT NOT NULL,
          base_url TEXT NOT NULL,
          protocol TEXT NOT NULL CHECK(protocol IN ('chat','responses','anthropic')),
          edition TEXT,
          requested_model TEXT NOT NULL,
          reported_model TEXT,
          suite_name TEXT NOT NULL DEFAULT 'self-test',
          started_at INTEGER NOT NULL,
          ended_at INTEGER NOT NULL,
          score REAL NOT NULL CHECK(score BETWEEN 0 AND 100),
          public_score REAL CHECK(public_score BETWEEN 0 AND 100),
          private_score REAL CHECK(private_score BETWEEN 0 AND 100),
          private_total INTEGER NOT NULL DEFAULT 0 CHECK(private_total >= 0),
          anti_cheat_flag TEXT NOT NULL DEFAULT 'normal' CHECK(anti_cheat_flag IN ('normal','suspected_cheating','high_abandon','no_private')),
          merkle_root TEXT,
          anti_cheat_json TEXT,
          samples_total INTEGER NOT NULL CHECK(samples_total BETWEEN 1 AND 100),
          samples_passed INTEGER NOT NULL CHECK(samples_passed BETWEEN 0 AND 100),
          requests INTEGER NOT NULL DEFAULT 1 CHECK(requests BETWEEN 1 AND 300),
          truncations INTEGER NOT NULL DEFAULT 0 CHECK(truncations >= 0),
          anomalies INTEGER NOT NULL DEFAULT 0 CHECK(anomalies >= 0),
          failures INTEGER NOT NULL DEFAULT 0 CHECK(failures >= 0),
          known_tokens INTEGER CHECK(known_tokens >= 0),
          usage_count INTEGER NOT NULL DEFAULT 0 CHECK(usage_count >= 0),
          avg_ttft_ms INTEGER CHECK(avg_ttft_ms >= 0),
          avg_latency_ms INTEGER CHECK(avg_latency_ms >= 0),
          avg_tps REAL CHECK(avg_tps >= 0),
          attempts_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
          reviewed_at INTEGER,
          promoted_task_id TEXT,
          created_at INTEGER NOT NULL DEFAULT (unixepoch()),
          CHECK(ended_at >= started_at)
        );
        INSERT INTO self_tests_v2(${colsCsv}) SELECT ${colsCsv} FROM self_tests;
        DROP TABLE self_tests;
        ALTER TABLE self_tests_v2 RENAME TO self_tests;
        COMMIT;
      `);
    } catch (err) {
      db.exec("ROLLBACK;");
      throw err;
    } finally {
      db.exec("PRAGMA foreign_keys = ON;");
    }
  }
}

function importBankFile(db, filePath, defaultVisibility) {
  if (!existsSync(filePath)) return;
  const raw = JSON.parse(readFileSync(filePath, "utf8"));
  const items = Array.isArray(raw) ? raw : raw?.items;
  const fileVis = (!Array.isArray(raw) && raw?.visibility) || defaultVisibility;
  if (!Array.isArray(items) || !items.length) return;
  const stmt = db.prepare(
    "INSERT OR IGNORE INTO question_bank(sample_id,dataset,visibility,sha256,prompt,scorer,answer,meta_json) VALUES(?,?,?,?,?,?,?,?)",
  );
  db.exec("BEGIN");
  try {
    for (const q of items) {
      const ansStr = typeof q.answer === "string" ? q.answer : JSON.stringify(q.answer);
      const vis = q.visibility === "private" || fileVis === "private" ? "private" : "public";
      const digest = questionSha256(q.dataset, q.prompt, q.scorer, ansStr);
      stmt.run(
        q.sample_id,
        q.dataset,
        vis,
        digest,
        String(q.prompt).trim(),
        q.scorer,
        ansStr,
        JSON.stringify(q.meta || {}),
      );
    }
    db.exec("COMMIT");
  } catch (e) {
    db.exec("ROLLBACK");
    throw e;
  }
}

function seedQuestionBank(db) {
  const pubCount = db
    .prepare("SELECT count(*) AS n FROM question_bank WHERE visibility='public'")
    .get();
  if (!pubCount || pubCount.n === 0) {
    importBankFile(db, "data/question_bank.json", "public");
  }
  const privCount = db
    .prepare("SELECT count(*) AS n FROM question_bank WHERE visibility='private'")
    .get();
  if (!privCount || privCount.n === 0) {
    importBankFile(db, "data/private_bank.json", "private");
  }
}

export function database(file = ":memory:") {
  const db = new DatabaseSync(file);
  if (!db.prepare("select 1 from sqlite_master where name='stations'").get())
    db.exec(readFileSync("docs/schema.sql", "utf8"));
  else ensureQuizTables(db);
  seedQuestionBank(db);
  return {
    prepare(sql) {
      const q = db.prepare(sql);
      let args = [];
      return {
        bind(...a) {
          args = a;
          return this;
        },
        first: () => q.get(...args),
        all: () => ({ results: q.all(...args) }),
        run: () => q.run(...args),
      };
    },
    batch(list) {
      db.exec("BEGIN");
      try {
        list.forEach((q) => q.run());
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },
  };
}
