-- 0009: app_settings — 少量系統設定的 key/value 存放（首個用途：There 橋接網址）
CREATE TABLE IF NOT EXISTS app_settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

