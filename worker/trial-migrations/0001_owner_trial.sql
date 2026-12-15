-- Fresh isolated trial database only; never apply to bnb-ops-db.
CREATE TABLE trial_metadata(key TEXT PRIMARY KEY, value TEXT NOT NULL);
INSERT INTO trial_metadata VALUES ('purpose','bnb-owner-trial-v1');
CREATE TABLE draft_inquiries (
  id TEXT PRIMARY KEY, line_user_id TEXT NOT NULL, text TEXT NOT NULL,
  matched_keyword TEXT NOT NULL, created_at TEXT NOT NULL, status TEXT NOT NULL
);
-- Opt-in pilot. Apply to an isolated database first; no automatic cloud writes.
CREATE TABLE workflow_inbound (
  event_id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  event_at INTEGER NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','processed','needs_review')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  received_at INTEGER NOT NULL
);
CREATE INDEX workflow_inbound_pending ON workflow_inbound(status, received_at);
CREATE TABLE workflow_sessions (
  conversation_id TEXT PRIMARY KEY,
  state_json TEXT,
  revision INTEGER NOT NULL,
  last_event_at INTEGER NOT NULL
);
CREATE TABLE workflow_locks (id TEXT PRIMARY KEY, token TEXT, lease_until INTEGER NOT NULL DEFAULT 0);
INSERT INTO workflow_locks(id) VALUES ('processor');
-- A failed guard aborts the entire D1 batch, including state, inquiry and outbox.
CREATE TABLE workflow_commits (event_id TEXT PRIMARY KEY, valid INTEGER NOT NULL CHECK(valid=1));
CREATE TABLE workflow_outbox (
  id TEXT PRIMARY KEY,
  event_id TEXT NOT NULL UNIQUE,
  conversation_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  text TEXT NOT NULL,
  retry_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL DEFAULT 'pending_review' CHECK(status IN ('pending_review','ready','sending','retry','accepted','blocked','failed','uncertain')),
  approved_at INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  first_attempt_at INTEGER,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  lease_until INTEGER NOT NULL DEFAULT 0,
  claim_token TEXT,
  request_id TEXT,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX workflow_outbox_pending ON workflow_outbox(status, next_attempt_at);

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
