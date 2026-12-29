CREATE TABLE IF NOT EXISTS knowledge (
  id TEXT PRIMARY KEY,
  url TEXT NOT NULL,
  creator TEXT,
  title TEXT,
  published TEXT,
  relevant INTEGER NOT NULL DEFAULT 0,
  topic TEXT,
  summary TEXT,
  tips_json TEXT,
  transcript TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS knowledge_created ON knowledge (created_at);
CREATE INDEX IF NOT EXISTS knowledge_relevant ON knowledge (relevant, created_at);
