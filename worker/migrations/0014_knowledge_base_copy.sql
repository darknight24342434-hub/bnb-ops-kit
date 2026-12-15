-- 0014: knowledge base cloud copy draft
-- 草稿用途：雲端抄本乙的 D1 建表。此檔本單只落地，禁止 apply 到 remote。
-- 真相源：05.客服素材\民宿小幫手標準問答庫_v3_業主終確_20260720.md。

CREATE TABLE IF NOT EXISTS knowledge_base_versions (
  version_id TEXT PRIMARY KEY,
  source_name TEXT NOT NULL,
  source_path TEXT NOT NULL,
  source_sha256 TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  content_bytes INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'staged',
  pushed_by TEXT,
  pushed_at TEXT,
  verified_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (length(source_sha256) = 64),
  CHECK (length(content_sha256) = 64),
  CHECK (content_bytes > 0),
  CHECK (status IN ('staged', 'active', 'superseded', 'rejected')),
  CHECK (source_sha256 = content_sha256)
);

CREATE TABLE IF NOT EXISTS knowledge_base_entries (
  entry_id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL,
  section_title TEXT NOT NULL,
  question TEXT NOT NULL,
  answer TEXT NOT NULL,
  source_order INTEGER NOT NULL,
  entry_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (version_id) REFERENCES knowledge_base_versions(version_id),
  CHECK (source_order > 0),
  CHECK (length(entry_sha256) = 64)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_base_entries_version_order
  ON knowledge_base_entries(version_id, source_order);

CREATE INDEX IF NOT EXISTS idx_knowledge_base_versions_active
  ON knowledge_base_versions(status, verified_at);

CREATE TABLE IF NOT EXISTS knowledge_base_fingerprint_checks (
  check_id TEXT PRIMARY KEY,
  version_id TEXT NOT NULL,
  master_sha256 TEXT NOT NULL,
  local_copy_sha256 TEXT,
  cloud_copy_sha256 TEXT NOT NULL,
  result TEXT NOT NULL,
  checked_at TEXT NOT NULL,
  note TEXT,
  FOREIGN KEY (version_id) REFERENCES knowledge_base_versions(version_id),
  CHECK (length(master_sha256) = 64),
  CHECK (local_copy_sha256 IS NULL OR length(local_copy_sha256) = 64),
  CHECK (length(cloud_copy_sha256) = 64),
  CHECK (result IN ('match', 'mismatch', 'incomplete'))
);

CREATE INDEX IF NOT EXISTS idx_knowledge_base_fingerprint_checks_time
  ON knowledge_base_fingerprint_checks(checked_at);
