// Budget ₹5's own tables. Only new tables: nothing that exists is changed.
import { db } from "../db.js";

db.exec(`
CREATE TABLE IF NOT EXISTS b5_calls (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  attempt_id TEXT NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,                 -- one marking of one sheet; a deliberate re-mark is a new run
  call_key TEXT NOT NULL,               -- e.g. grader:1, checker:1, judge:q7:1
  model TEXT NOT NULL, speed TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'reserved' CHECK (state IN ('reserved','sent','done','failed')),
  reserved_inr REAL NOT NULL,           -- worst case, held until the real cost is known
  cost_inr REAL,                        -- the real cost; NULL until known
  input_tokens INTEGER, output_tokens INTEGER, thinking_tokens INTEGER, cached_tokens INTEGER,
  usd_inr REAL NOT NULL, batch_id TEXT, error TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP, finished_at TEXT,
  UNIQUE (run_id, call_key)             -- the same call can never be paid for twice
)`);
db.exec("CREATE INDEX IF NOT EXISTS idx_b5_calls_attempt ON b5_calls(attempt_id)");
