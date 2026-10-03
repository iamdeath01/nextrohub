-- Browser sign-in links a Windows host without exposing its persistent credential.
CREATE TABLE IF NOT EXISTS host_device_signins (
  id uuid PRIMARY KEY,
  request_hash text NOT NULL UNIQUE,
  poll_hash text NOT NULL UNIQUE,
  pc_name text NOT NULL,
  existing_machine_id uuid REFERENCES machines(id) ON DELETE CASCADE,
  existing_token_hash text,
  approved_owner_id uuid REFERENCES users(id) ON DELETE CASCADE,
  consumed_at timestamptz,
  expires_at timestamptz NOT NULL DEFAULT now() + interval '5 minutes',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS host_device_signins_expiry_idx ON host_device_signins(expires_at);
ALTER TABLE host_device_signins ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON host_device_signins FROM PUBLIC;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
    EXECUTE 'REVOKE ALL ON host_device_signins FROM anon';
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
    EXECUTE 'REVOKE ALL ON host_device_signins FROM authenticated';
  END IF;
END $$;
