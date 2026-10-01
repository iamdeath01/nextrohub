-- Internal, non-redeemable platform coins. Every balance change is an immutable ledger row.
ALTER TABLE payment_orders DROP CONSTRAINT IF EXISTS payment_orders_provider_check;
ALTER TABLE payment_orders ADD CONSTRAINT payment_orders_provider_check
  CHECK (provider IN ('razorpay','mock','free','coins'));
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS player_playback_ready_at timestamptz;

CREATE TABLE IF NOT EXISTS coin_transfers (
  id uuid PRIMARY KEY,
  sender_id uuid NOT NULL REFERENCES users(id),
  recipient_id uuid NOT NULL REFERENCES users(id),
  amount bigint NOT NULL CHECK (amount > 0),
  idempotency_key uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (sender_id <> recipient_id),
  UNIQUE (sender_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS coin_grants (
  id uuid PRIMARY KEY,
  recipient_id uuid NOT NULL REFERENCES users(id),
  amount bigint NOT NULL CHECK (amount > 0),
  reason text NOT NULL CHECK (length(reason) BETWEEN 8 AND 240),
  idempotency_key uuid NOT NULL UNIQUE,
  actor_token_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS coin_ledger (
  id uuid PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES users(id),
  delta bigint NOT NULL CHECK (delta <> 0),
  kind text NOT NULL CHECK (kind IN ('transfer_sent','transfer_received','session_spend','session_earn','session_refund','promotional_grant')),
  transfer_id uuid REFERENCES coin_transfers(id),
  grant_id uuid REFERENCES coin_grants(id),
  session_id uuid REFERENCES sessions(id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind IN ('transfer_sent','transfer_received') AND transfer_id IS NOT NULL AND grant_id IS NULL AND session_id IS NULL)
      OR (kind='promotional_grant' AND grant_id IS NOT NULL AND transfer_id IS NULL AND session_id IS NULL)
      OR (kind IN ('session_spend','session_earn','session_refund') AND session_id IS NOT NULL AND transfer_id IS NULL AND grant_id IS NULL)),
  CHECK ((kind IN ('transfer_sent','session_spend') AND delta < 0)
      OR (kind IN ('transfer_received','session_earn','session_refund','promotional_grant') AND delta > 0))
);
CREATE UNIQUE INDEX IF NOT EXISTS coin_ledger_transfer_user_kind_idx
  ON coin_ledger(transfer_id,user_id,kind) WHERE transfer_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS coin_ledger_session_user_kind_idx
  ON coin_ledger(session_id,user_id,kind) WHERE session_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS coin_ledger_grant_user_idx ON coin_ledger(grant_id,user_id) WHERE grant_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS coin_ledger_user_created_idx ON coin_ledger(user_id,created_at DESC);
