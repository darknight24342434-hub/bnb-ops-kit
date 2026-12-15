-- Record the first fast acknowledgement claimed for each LINE conversation.
CREATE TABLE fast_ack_log (
  line_user_id TEXT PRIMARY KEY,
  first_acked_at TEXT NOT NULL
);
