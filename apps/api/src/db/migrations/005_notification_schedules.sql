CREATE TABLE IF NOT EXISTS notification_schedules (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  status TEXT NOT NULL CHECK (status IN ('active', 'stopped')),
  definition JSONB NOT NULL,
  floor_at TEXT NOT NULL,
  last_fire_at TEXT NULL,
  next_at TEXT NULL,
  claim_id TEXT NULL,
  claimed_at TEXT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  retry_at TEXT NULL,
  last_error_code TEXT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (device_id) REFERENCES device_subscriptions(device_id)
);

CREATE INDEX IF NOT EXISTS idx_notification_schedules_due
ON notification_schedules(next_at) WHERE next_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_notification_schedules_device
ON notification_schedules(device_id);
