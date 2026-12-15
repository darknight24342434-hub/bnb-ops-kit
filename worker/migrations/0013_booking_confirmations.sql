CREATE TABLE booking_confirmation_requests (
  inquiry_id TEXT PRIMARY KEY,
  source_message_ids TEXT NOT NULL,
  checkin_date TEXT NOT NULL,
  checkout_date TEXT NOT NULL,
  building TEXT NOT NULL,
  room_type_raw TEXT NOT NULL,
  guests_total INTEGER NOT NULL,
  total_amount REAL NOT NULL,
  customer_name_fingerprint TEXT NOT NULL,
  phone_fingerprint TEXT NOT NULL,
  line_target_fingerprint TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (inquiry_id) REFERENCES draft_inquiries(id),
  CHECK (guests_total > 0),
  CHECK (total_amount >= 0),
  CHECK (status IN ('pending', 'confirmed', 'failed'))
);

CREATE TABLE booking_confirmation_request_sources (
  source_message_id TEXT PRIMARY KEY,
  inquiry_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (source_message_id) REFERENCES there_inbox(id),
  FOREIGN KEY (inquiry_id) REFERENCES booking_confirmation_requests(inquiry_id)
);

CREATE INDEX idx_booking_confirmation_request_sources_inquiry
  ON booking_confirmation_request_sources(inquiry_id);

CREATE TABLE booking_evidence_artifacts (
  artifact_id TEXT PRIMARY KEY,
  inquiry_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  source_url TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  content_sha256 TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (inquiry_id) REFERENCES booking_confirmation_requests(inquiry_id),
  CHECK (kind IN ('order_query', 'order_detail', 'inventory_stays')),
  CHECK (length(content_sha256) = 64)
);

CREATE INDEX idx_booking_evidence_artifacts_request
  ON booking_evidence_artifacts(inquiry_id, kind, captured_at);

CREATE TRIGGER booking_evidence_requires_pending_request
BEFORE INSERT ON booking_evidence_artifacts
WHEN NOT EXISTS (
  SELECT 1
  FROM booking_confirmation_requests
  WHERE inquiry_id = NEW.inquiry_id AND status = 'pending'
)
BEGIN
  SELECT RAISE(ABORT, 'booking_evidence_request_not_pending');
END;

CREATE TABLE booking_confirmations (
  inquiry_id TEXT PRIMARY KEY,
  owlnest_order_no TEXT NOT NULL UNIQUE,
  source_message_ids TEXT NOT NULL,
  checkin_date TEXT NOT NULL,
  checkout_date TEXT NOT NULL,
  building TEXT NOT NULL,
  room_type_raw TEXT NOT NULL,
  guests_total INTEGER NOT NULL,
  total_amount REAL NOT NULL,
  payment_status TEXT,
  hold_expires_at TEXT NOT NULL,
  order_query_artifact_id TEXT NOT NULL,
  order_detail_artifact_id TEXT NOT NULL,
  inventory_stays_artifact_id TEXT NOT NULL,
  evidence_observed_at TEXT NOT NULL,
  manual_reviewed_by TEXT NOT NULL,
  manual_reviewed_at TEXT NOT NULL,
  verified_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (inquiry_id) REFERENCES booking_confirmation_requests(inquiry_id),
  FOREIGN KEY (owlnest_order_no) REFERENCES bookings(order_no),
  FOREIGN KEY (order_query_artifact_id) REFERENCES booking_evidence_artifacts(artifact_id),
  FOREIGN KEY (order_detail_artifact_id) REFERENCES booking_evidence_artifacts(artifact_id),
  FOREIGN KEY (inventory_stays_artifact_id) REFERENCES booking_evidence_artifacts(artifact_id),
  CHECK (guests_total > 0),
  CHECK (total_amount >= 0),
  CHECK (
    order_query_artifact_id <> order_detail_artifact_id
    AND order_query_artifact_id <> inventory_stays_artifact_id
    AND order_detail_artifact_id <> inventory_stays_artifact_id
  )
);

CREATE TABLE booking_confirmation_sources (
  source_message_id TEXT PRIMARY KEY,
  inquiry_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  FOREIGN KEY (source_message_id) REFERENCES there_inbox(id),
  FOREIGN KEY (inquiry_id) REFERENCES booking_confirmations(inquiry_id)
);

CREATE TRIGGER booking_confirmation_finalizes_pending_states
AFTER INSERT ON booking_confirmations
BEGIN
  UPDATE booking_confirmation_requests
  SET status = 'confirmed', updated_at = NEW.updated_at
  WHERE inquiry_id = NEW.inquiry_id AND status = 'pending';

  SELECT CASE WHEN changes() <> 1
    THEN RAISE(ABORT, 'booking_confirmation_request_not_pending')
  END;

  UPDATE draft_inquiries
  SET status = 'handled'
  WHERE id = NEW.inquiry_id AND status = 'pending';

  SELECT CASE WHEN changes() <> 1
    THEN RAISE(ABORT, 'booking_confirmation_draft_not_pending')
  END;
END;

