-- 0026: preserve LINE OA outbound provenance for three-way reply attribution.
-- Existing rows remain NULL and are displayed as unclassified until scanned again.

ALTER TABLE console_shadow_messages ADD COLUMN send_id TEXT;
ALTER TABLE console_shadow_messages ADD COLUMN biz_id TEXT;

CREATE INDEX IF NOT EXISTS idx_console_shadow_messages_biz_id
  ON console_shadow_messages(biz_id);
