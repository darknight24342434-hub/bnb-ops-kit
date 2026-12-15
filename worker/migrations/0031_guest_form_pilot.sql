-- Isolated pilot only. Guest identity is supplied by a verified server adapter.
CREATE TABLE guest_submissions (
  id TEXT PRIMARY KEY,
  actor_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  payload_hash TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  UNIQUE(actor_id,idempotency_key),
  FOREIGN KEY(id) REFERENCES draft_inquiries(id)
);
CREATE TABLE workflow_review_audit (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE guest_owner_audit (
  id TEXT PRIMARY KEY,
  inquiry_id TEXT NOT NULL,
  action TEXT NOT NULL CHECK(action IN ('handled')),
  actor TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);
