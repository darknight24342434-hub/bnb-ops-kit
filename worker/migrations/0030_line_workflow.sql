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
