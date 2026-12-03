-- Self-learning feedback loop (src/learning.js). Apply with:
--   npx wrangler d1 migrations apply tpx-learning --remote

-- Every human correction on a card: edit-then-send, write by hand, or reject.
CREATE TABLE IF NOT EXISTS feedback (
  id            TEXT PRIMARY KEY,          -- "<epoch ms>:<random>"
  at            INTEGER NOT NULL,          -- epoch ms
  day           TEXT NOT NULL,             -- YYYY-MM-DD (UTC)
  kind          TEXT NOT NULL,             -- edit | write | reject
  channel       TEXT NOT NULL,             -- email | linkedin | followup
  by_user       TEXT,                      -- Slack member ID
  campaign      TEXT,
  brand         TEXT,                      -- "AI Search Engineers" / "Trustpoint Xposure"
  brand_key     TEXT,                      -- asie | tpx
  intent        TEXT,
  step          INTEGER DEFAULT 0,         -- follow-up step (0 = reply)
  lead_message  TEXT,                      -- emails and phone numbers removed
  ai_draft      TEXT,
  final         TEXT,
  reason        TEXT,                      -- reject reason
  pct_changed   INTEGER,                   -- % of the draft changed (edits only)
  diff_json     TEXT                       -- word diff: removed / added runs and flags
);
CREATE INDEX IF NOT EXISTS idx_feedback_at ON feedback (at);
CREATE INDEX IF NOT EXISTS idx_feedback_kind_at ON feedback (kind, at);

-- Rules proposed by the weekly style review, waiting for a person.
CREATE TABLE IF NOT EXISTS proposals (
  id            TEXT PRIMARY KEY,
  created_at    INTEGER NOT NULL,
  status        TEXT NOT NULL,             -- proposed | approved | rejected
  rule          TEXT NOT NULL,
  why           TEXT,
  scope_json    TEXT,                      -- {"channel","brand","intent"}
  evidence_json TEXT,                      -- feedback ids
  replaces      TEXT,
  slack_channel TEXT,
  slack_ts      TEXT,
  decided_by    TEXT,
  decided_at    INTEGER
);
CREATE INDEX IF NOT EXISTS idx_proposals_status ON proposals (status, created_at);

-- Approved rules. active = 0 keeps the history when a rule is turned off or replaced.
CREATE TABLE IF NOT EXISTS rules (
  id            TEXT PRIMARY KEY,
  text          TEXT NOT NULL,
  scope_json    TEXT,
  approved_by   TEXT,
  approved_at   INTEGER,
  evidence      INTEGER DEFAULT 0,
  edited        INTEGER DEFAULT 0,
  active        INTEGER NOT NULL DEFAULT 1,
  disabled_at   INTEGER,
  disabled_by   TEXT
);
CREATE INDEX IF NOT EXISTS idx_rules_active ON rules (active);
