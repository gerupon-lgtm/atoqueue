CREATE TABLE IF NOT EXISTS notification_recovery_codes (
  space_id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_recovery_codes_hash
ON notification_recovery_codes(app_id, code_hash);
