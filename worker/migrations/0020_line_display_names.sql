-- Cache LINE profile display names for reply-review identity checks.
CREATE TABLE line_display_names (
  line_user_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  fetched_at TEXT NOT NULL
);
