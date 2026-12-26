CREATE TABLE IF NOT EXISTS notification_members (
  id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  space_id TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('manager', 'receiver')),
  secret_hash TEXT NOT NULL,
  device_id TEXT NULL UNIQUE,
  check_number TEXT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  FOREIGN KEY (device_id) REFERENCES device_subscriptions(device_id)
);

CREATE INDEX IF NOT EXISTS idx_notification_members_space
ON notification_members(space_id);

CREATE TABLE IF NOT EXISTS notification_link_codes (
  space_id TEXT PRIMARY KEY,
  app_id TEXT NOT NULL,
  code_hash TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_notification_link_codes_hash
ON notification_link_codes(app_id, code_hash);

CREATE TABLE IF NOT EXISTS notification_deliveries (
  schedule_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  fire_at TEXT NOT NULL,
  claim_id TEXT NULL,
  claimed_at TEXT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK (attempt_count >= 0),
  retry_at TEXT NULL,
  last_error_code TEXT NULL,
  PRIMARY KEY (schedule_id, device_id),
  FOREIGN KEY (schedule_id) REFERENCES notification_schedules(id) ON DELETE CASCADE,
  FOREIGN KEY (device_id) REFERENCES device_subscriptions(device_id)
);

ALTER TABLE notification_schedules ADD COLUMN IF NOT EXISTS space_id TEXT NULL;
ALTER TABLE notification_schedules ALTER COLUMN device_id DROP NOT NULL;

CREATE INDEX IF NOT EXISTS idx_notification_schedules_space
ON notification_schedules(space_id);

INSERT INTO notification_members (id, app_id, space_id, role, secret_hash, device_id, created_at, updated_at)
SELECT device_id, app_id, device_id, 'manager', secret_hash, device_id, created_at, updated_at
FROM device_subscriptions device
WHERE EXISTS (
  SELECT 1 FROM notification_schedules schedule
  WHERE schedule.device_id = device.device_id AND schedule.space_id IS NULL
)
ON CONFLICT DO NOTHING;

UPDATE notification_schedules schedule
SET space_id = COALESCE(
  (SELECT member.space_id FROM notification_members member WHERE member.device_id = schedule.device_id),
  schedule.device_id
)
WHERE schedule.space_id IS NULL AND schedule.device_id IS NOT NULL;
