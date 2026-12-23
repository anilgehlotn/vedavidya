// Budget ₹5's own tables. Only new tables: nothing that exists is changed.
import { all, db } from "../db.js";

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

db.exec(`
-- One marking of one sheet, with everything needed to carry on after a restart.
CREATE TABLE IF NOT EXISTS b5_runs (
  id TEXT PRIMARY KEY,
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  attempt_id TEXT NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
  speed TEXT NOT NULL CHECK (speed IN ('batch','instant')),
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','grading','checking','needs_review','done','failed')),
  step INTEGER NOT NULL DEFAULT 0,       -- only the job carrying this number may continue the run
  questions TEXT NOT NULL,               -- the approved criteria, as they were when marking started
  files TEXT NOT NULL,
  geometry TEXT,                         -- how each page was straightened, to place marks on the original
  grader TEXT, checker TEXT, judge TEXT NOT NULL DEFAULT '{}',
  notes TEXT NOT NULL DEFAULT '[]',      -- e.g. "GLM didn't answer", shown to the teacher
  detail TEXT,                           -- every examiner's mark and reason per question (staff only)
  error TEXT, charge_ref TEXT, created_by TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP, finished_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_b5_runs_attempt ON b5_runs(attempt_id, created_at);
-- A sheet can only be in one unfinished marking at a time.
CREATE UNIQUE INDEX IF NOT EXISTS idx_b5_runs_active ON b5_runs(attempt_id) WHERE state IN ('queued','grading','checking');
-- The paper's yes/no criteria. They count only while approved and while the paper is unchanged (paper_hash).
CREATE TABLE IF NOT EXISTS b5_criteria (
  paper_id TEXT PRIMARY KEY REFERENCES question_papers(id) ON DELETE CASCADE,
  paper_hash TEXT NOT NULL, questions TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'ready' CHECK (state IN ('making','ready','failed')), error TEXT, cost_inr REAL NOT NULL DEFAULT 0,
  approved_by TEXT, approved_at TEXT, updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Per test: where the name, roll number and school are printed ([{page: "first"|"all", x, y, w, h}], fractions of the page), and the Instant switch.
CREATE TABLE IF NOT EXISTS b5_tests (
  test_id TEXT PRIMARY KEY REFERENCES tests(id) ON DELETE CASCADE,
  boxes TEXT NOT NULL DEFAULT '[]', instant INTEGER NOT NULL DEFAULT 0, saved_by TEXT, saved_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- Who confirmed or changed which mark, and when. Kept like grade_corrections: no foreign keys.
CREATE TABLE IF NOT EXISTS b5_reviews (
  id INTEGER PRIMARY KEY AUTOINCREMENT, org_id TEXT NOT NULL, attempt_id TEXT NOT NULL, run_id TEXT NOT NULL, question_id TEXT NOT NULL,
  ai_marks REAL, old_marks REAL, new_marks REAL NOT NULL, note TEXT, teacher_id TEXT NOT NULL, at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_b5_reviews ON b5_reviews(attempt_id);
-- A parent's permission to send this student's (masked) sheets to Z.ai. withdrawn_at set: no longer allowed.
CREATE TABLE IF NOT EXISTS b5_consent (
  student_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  recorded_by TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', given_at TEXT DEFAULT CURRENT_TIMESTAMP, withdrawn_at TEXT
);
-- App-wide provider keys, encrypted (AES-256-GCM). Only the last 4 characters are ever shown.
CREATE TABLE IF NOT EXISTS b5_keys (
  provider TEXT PRIMARY KEY, key_enc TEXT NOT NULL, last4 TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  tested_at TEXT, test_error TEXT, saved_by TEXT, saved_at TEXT DEFAULT CURRENT_TIMESTAMP
);
-- An institute's own Z.ai key, saved by its admin in Settings and used only for that institute. Encrypted the same way.
CREATE TABLE IF NOT EXISTS b5_org_keys (
  org_id TEXT PRIMARY KEY REFERENCES orgs(id) ON DELETE CASCADE, key_enc TEXT NOT NULL, last4 TEXT NOT NULL,
  tested_at TEXT, test_error TEXT, saved_by TEXT, saved_at TEXT DEFAULT CURRENT_TIMESTAMP
)`);
// What else shaped the requests (name boxes, subject, the teacher's rules): a failed marking is only carried on while this is the same.
if (!all<{ name: string }>("PRAGMA table_info(b5_runs)").some((c) => c.name === "context")) db.exec("ALTER TABLE b5_runs ADD COLUMN context TEXT");
