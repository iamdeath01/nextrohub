ALTER TABLE users ADD COLUMN recovery_code_hash text
  CHECK (recovery_code_hash IS NULL OR recovery_code_hash ~ '^[0-9a-f]{64}$');
ALTER TABLE users ADD COLUMN recovery_code_issued_at timestamptz;
