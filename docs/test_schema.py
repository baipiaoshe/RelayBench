from pathlib import Path
import sqlite3

c = sqlite3.connect(':memory:')
c.row_factory = sqlite3.Row
c.executescript(Path(__file__).with_name('schema.sql').read_text())
c.execute("INSERT INTO email_grants VALUES ('g','a@example.org',unixepoch()+60,NULL)")
c.execute("INSERT INTO stations VALUES (1,'https://example.org/v1','demo','g','approved',1)")
for model in ('A','B'):
    c.execute("INSERT INTO suites VALUES ('e',?,'chat','v1','us')",(model,))
    c.execute("INSERT INTO samples VALUES ('e',?,'q1')",(model,))
    c.execute("INSERT INTO runs VALUES (?,1,'e',?,'eval',1,10,'completed',NULL,11)",(model,model))

def record(model, n, status, reason=None, points=None, tokens=None):
    c.execute("INSERT INTO attempts VALUES (?,'e',?,'q1',?,?,?, ?,NULL,?,?,NULL,?)",
              (model,model,n,n,status,reason,tokens,tokens,points))

record('A',1,'failed')
record('A',2,'ok','stop',1,10)
a = c.execute('SELECT * FROM leaderboard').fetchone()
assert a['grade']==100 and a['failure_rate']==0.5 and a['final_failures']==0
assert a['known_tokens']==20 and a['usage_count']==1
assert not c.execute('SELECT * FROM overall').fetchone()
record('B',1,'truncated','length',tokens=5)
b = c.execute('SELECT * FROM overall').fetchone()
assert b['grade']==50 and b['truncation_rate']==1/3 and b['known_tokens']==30
c.execute("INSERT INTO runs VALUES ('new',1,'e','B','eval',12,14,'completed',NULL,15)")
c.execute("INSERT INTO attempts VALUES ('new','e','B','q1',1,13,'abnormal',NULL,NULL,NULL,NULL,NULL,NULL)")
b = c.execute('SELECT * FROM overall').fetchone()
assert b['anomaly_rate']==1/3 and b['truncation_rate']==0 and b['requests']==3
print('OK')
