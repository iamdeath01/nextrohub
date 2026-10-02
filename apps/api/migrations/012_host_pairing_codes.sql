-- One-time deep-link pairing. Only a hash of the short-lived code is stored.
CREATE TABLE IF NOT EXISTS host_pairing_codes (
  id uuid PRIMARY KEY,
  machine_id uuid NOT NULL REFERENCES machines(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users(id),
  code_hash text NOT NULL UNIQUE CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  consumed_at timestamptz,
  revoked_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (consumed_at IS NULL OR revoked_at IS NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS host_pairing_one_pending_per_machine_idx
  ON host_pairing_codes(machine_id) WHERE consumed_at IS NULL AND revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS host_pairing_expiry_idx ON host_pairing_codes(expires_at);

DO $$
BEGIN
  EXECUTE 'ALTER TABLE host_pairing_codes ENABLE ROW LEVEL SECURITY';
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
    EXECUTE 'REVOKE ALL PRIVILEGES ON TABLE host_pairing_codes FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
    EXECUTE 'REVOKE ALL PRIVILEGES ON TABLE host_pairing_codes FROM authenticated';
  END IF;
  EXECUTE 'REVOKE ALL PRIVILEGES ON TABLE host_pairing_codes FROM PUBLIC';
END;
$$;
