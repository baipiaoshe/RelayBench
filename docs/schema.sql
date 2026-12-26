-- SQLite 参考设计；每个连接都要开启 foreign_keys。
PRAGMA foreign_keys = ON;
CREATE TABLE email_grants (
  id TEXT PRIMARY KEY NOT NULL, -- 验证成功后签发的随机凭证摘要
  email TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  consumed_at INTEGER
);
CREATE TABLE stations (
  id INTEGER PRIMARY KEY,
  canonical_base_url TEXT NOT NULL UNIQUE COLLATE BINARY,
  name TEXT NOT NULL,
  grant_id TEXT NOT NULL UNIQUE REFERENCES email_grants(id),
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected')),
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TRIGGER consume_grant BEFORE INSERT ON stations BEGIN
  UPDATE email_grants SET consumed_at = unixepoch()
    WHERE id = NEW.grant_id AND consumed_at IS NULL AND expires_at > unixepoch();
  SELECT CASE WHEN changes() <> 1 THEN RAISE(ABORT,'invalid grant') END;
END;
-- 每期每模型绑定一个固定配置和样本清单。时间均为 UTC Unix 秒。
CREATE TABLE suites (
  edition TEXT NOT NULL, model TEXT NOT NULL, protocol TEXT NOT NULL,
  suite_version TEXT NOT NULL, region TEXT NOT NULL,
  PRIMARY KEY(edition, model)
);
CREATE TABLE samples (
  edition TEXT NOT NULL, model TEXT NOT NULL, sample_id TEXT NOT NULL,
  PRIMARY KEY(edition, model, sample_id),
  FOREIGN KEY(edition, model) REFERENCES suites
);
CREATE TABLE quiz_samples (
  edition TEXT NOT NULL, model TEXT NOT NULL, sample_id TEXT NOT NULL,
  PRIMARY KEY(edition, model, sample_id)
);
-- 官方订阅由管理员另行录入，不要求虚构站点、请求或 usage。
CREATE TABLE manual_baselines (
  id INTEGER PRIMARY KEY, edition TEXT NOT NULL, model TEXT NOT NULL,
  subscription_label TEXT NOT NULL, started_at INTEGER NOT NULL, ended_at INTEGER NOT NULL,
  score REAL NOT NULL CHECK(score BETWEEN 0 AND 100), published_at INTEGER,
  CHECK(ended_at>=started_at), FOREIGN KEY(edition,model) REFERENCES suites
);
CREATE TABLE runs (
  task_id TEXT PRIMARY KEY NOT NULL, station_id INTEGER NOT NULL REFERENCES stations,
  edition TEXT NOT NULL, model TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('eval','perf')),
  started_at INTEGER NOT NULL, ended_at INTEGER,
  status TEXT NOT NULL CHECK(status IN ('running','completed','failed','stopped')),
  public_summary TEXT, published_at INTEGER,
  FOREIGN KEY(edition,model) REFERENCES suites,
  UNIQUE(task_id,edition,model),
  CHECK(published_at IS NULL OR (status='completed' AND ended_at IS NOT NULL AND ended_at>=started_at))
);
CREATE TABLE attempts (
  task_id TEXT NOT NULL, edition TEXT NOT NULL, model TEXT NOT NULL, sample_id TEXT NOT NULL,
  attempt INTEGER NOT NULL CHECK(attempt>=1), requested_at INTEGER NOT NULL,
  outcome TEXT NOT NULL CHECK(outcome IN ('ok','failed','truncated','abnormal')),
  finish_reason TEXT, error_class TEXT,
  input_tokens INTEGER CHECK(input_tokens>=0), output_tokens INTEGER CHECK(output_tokens>=0),
  total_tokens INTEGER CHECK(total_tokens>=0),
  score REAL CHECK(score BETWEEN 0 AND 1),
  CHECK(outcome='ok' OR score IS NULL),
  PRIMARY KEY(task_id,sample_id,attempt),
  FOREIGN KEY(task_id,edition,model) REFERENCES runs(task_id,edition,model),
  FOREIGN KEY(edition,model,sample_id) REFERENCES samples
);
CREATE VIEW run_metrics AS
WITH a AS (
  SELECT *,row_number() OVER(PARTITION BY task_id,sample_id ORDER BY attempt DESC) AS last_no,
    coalesce(total_tokens,input_tokens+output_tokens) AS tokens FROM attempts
), m AS (
  SELECT task_id, count(*) AS requests, count(DISTINCT sample_id) AS tested,
    sum(input_tokens) AS known_input, sum(output_tokens) AS known_output,
    sum(tokens) AS known_tokens, count(tokens) AS usage_count,
    sum(outcome='failed') AS failures, avg(outcome='failed') AS failure_rate,
    sum(outcome='truncated') AS truncations, avg(outcome='truncated') AS truncation_rate,
    sum(outcome='abnormal') AS anomalies, avg(outcome='abnormal') AS anomaly_rate,
    avg(outcome!='ok') AS issue_rate,
    sum(last_no=1 AND outcome='failed') AS final_failures,
    sum(last_no=1 AND outcome='ok' AND score IS NULL) AS ungraded,
    sum(CASE WHEN last_no=1 THEN coalesce(score,0) ELSE 0 END) AS points
  FROM a GROUP BY task_id
), manifest AS (
  SELECT s.edition,s.model,count(*) AS planned FROM samples s
  WHERE NOT EXISTS (
    SELECT 1 FROM quiz_samples qs
    WHERE qs.edition=s.edition AND qs.model=s.model AND qs.sample_id=s.sample_id
  )
  GROUP BY s.edition,s.model
)
SELECT r.station_id,r.edition,r.model,r.kind,r.started_at,r.ended_at,r.published_at,m.*,
  CASE WHEN r.public_summary='quiz_promoted' THEN m.tested ELSE coalesce(manifest.planned,0) END AS planned,
  CASE WHEN ungraded=0 AND kind='eval' AND (r.public_summary='quiz_promoted' OR (manifest.planned IS NOT NULL AND tested=manifest.planned))
    THEN 100.0*points/tested END AS grade
FROM runs r JOIN m USING(task_id) LEFT JOIN manifest USING(edition,model);
CREATE VIEW leaderboard AS
WITH latest AS (
  SELECT s.name,s.canonical_base_url,m.*,row_number() OVER(
    PARTITION BY edition,model,station_id ORDER BY ended_at DESC,task_id DESC) AS recency
  FROM run_metrics m JOIN stations s ON s.id=m.station_id
  WHERE s.status='approved' AND published_at IS NOT NULL AND grade IS NOT NULL
)
SELECT *,rank() OVER(PARTITION BY edition,model ORDER BY grade DESC) AS position
FROM latest WHERE recency=1;
CREATE VIEW overall AS
WITH totals AS (
  SELECT edition,station_id,name,canonical_base_url,count(*) AS covered,
    (SELECT count(*) FROM suites s WHERE s.edition=l.edition) AS required_models,
    avg(grade) AS grade, min(started_at) AS started_at,max(ended_at) AS ended_at,
    sum(requests) AS requests,sum(known_tokens) AS known_tokens,sum(usage_count) AS usage_count,
    1.0*sum(failures)/sum(requests) AS failure_rate,
    1.0*sum(truncations)/sum(requests) AS truncation_rate,
    1.0*sum(anomalies)/sum(requests) AS anomaly_rate
  FROM leaderboard l GROUP BY edition,station_id
)
SELECT *,rank() OVER(PARTITION BY edition ORDER BY grade DESC) AS position
FROM totals WHERE covered=required_models;
CREATE TABLE imports (id TEXT PRIMARY KEY);
CREATE TABLE limits (bucket TEXT PRIMARY KEY, hits INTEGER NOT NULL);
-- 前端自测用户账号与会话（密码使用 PBKDF2-SHA256，会话仅存 token 摘要）
CREATE TABLE users (
  id INTEGER PRIMARY KEY,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  username TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  created_at INTEGER NOT NULL DEFAULT (unixepoch())
);
CREATE TABLE user_sessions (
  token_hash TEXT PRIMARY KEY NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL DEFAULT (unixepoch()),
  expires_at INTEGER NOT NULL
);
-- 离线导出的 EvalScope 静态题库与私有防作弊题库（sha256 内容哈希防重复导入）
CREATE TABLE question_bank (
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
-- 一次性随机抽题会话（防篡改、防重放；抽题不下发答案且隐蔽混入私有题）
CREATE TABLE quiz_sessions (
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
-- 前端自测脱敏记录（盲评后丢弃正文，先入 pending 待审队列，审核通过后公开或并入主榜）
-- 注：多档同题测试时同一次 session_id 可对应多条不同 effort 记录，防重放由 quiz_sessions.submitted_at 与 id 主键保证
CREATE TABLE self_tests (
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
