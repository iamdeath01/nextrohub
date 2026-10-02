-- Canonical, non-cash coin values and a finite, auditable treasury.
-- Legacy *_paise values remain intact for historical INR records.

ALTER TABLE machines ADD COLUMN IF NOT EXISTS base_rate_coin_units_per_hour bigint;
UPDATE machines SET base_rate_coin_units_per_hour=base_price_per_hour_paise
  WHERE base_rate_coin_units_per_hour IS NULL;
ALTER TABLE machines ALTER COLUMN base_rate_coin_units_per_hour SET DEFAULT 2000;
ALTER TABLE machines ALTER COLUMN base_rate_coin_units_per_hour SET NOT NULL;
ALTER TABLE machines DROP CONSTRAINT IF EXISTS machines_base_rate_coin_units_check;
ALTER TABLE machines ADD CONSTRAINT machines_base_rate_coin_units_check
  CHECK (base_rate_coin_units_per_hour BETWEEN 1000 AND 5000);

ALTER TABLE games ADD COLUMN IF NOT EXISTS submitted_reference_price_coin_units bigint;
ALTER TABLE games ADD COLUMN IF NOT EXISTS reference_price_coin_units bigint;
ALTER TABLE games ADD COLUMN IF NOT EXISTS reference_price_status text NOT NULL DEFAULT 'none'
  CHECK (reference_price_status IN ('none','pending','reviewed'));
ALTER TABLE games ADD COLUMN IF NOT EXISTS reference_price_submitted_by uuid REFERENCES users(id);
ALTER TABLE games ADD COLUMN IF NOT EXISTS reference_price_reviewed_by uuid REFERENCES users(id);
ALTER TABLE games ADD COLUMN IF NOT EXISTS reference_price_reviewed_by_token_hash text;
ALTER TABLE games ADD COLUMN IF NOT EXISTS reference_price_reviewed_at timestamptz;
ALTER TABLE games DROP CONSTRAINT IF EXISTS games_reference_price_coin_units_check;
ALTER TABLE games ADD CONSTRAINT games_reference_price_coin_units_check CHECK (
  (submitted_reference_price_coin_units IS NULL OR submitted_reference_price_coin_units BETWEEN 0 AND 1000000000) AND
  (reference_price_coin_units IS NULL OR reference_price_coin_units BETWEEN 0 AND 1000000000)
);

ALTER TABLE sessions ADD COLUMN IF NOT EXISTS currency_code text
  CHECK (currency_code IS NULL OR currency_code IN ('COIN','INR'));
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS rate_coin_units_per_hour bigint;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS base_rate_coin_units_per_hour bigint;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS game_reference_price_coin_units bigint;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS prepay_coin_units bigint;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS charge_coin_units bigint;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS refund_coin_units bigint;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS host_earnings_coin_units bigint;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS game_value_multiplier_bps integer;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS demand_multiplier_bps integer;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS demand_reservations_15m integer;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS host_share_basis_points integer;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS platform_fee_basis_points integer;
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS startup_expires_at timestamptz;
ALTER TABLE payment_orders ADD COLUMN IF NOT EXISTS amount_coin_units bigint;

ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_coin_amounts_check;
ALTER TABLE sessions ADD CONSTRAINT sessions_coin_amounts_check CHECK (
  (rate_coin_units_per_hour IS NULL OR rate_coin_units_per_hour BETWEEN 0 AND 9007199254740991) AND
  (base_rate_coin_units_per_hour IS NULL OR base_rate_coin_units_per_hour BETWEEN 0 AND 9007199254740991) AND
  (game_reference_price_coin_units IS NULL OR game_reference_price_coin_units BETWEEN 0 AND 1000000000) AND
  (prepay_coin_units IS NULL OR prepay_coin_units BETWEEN 0 AND 9007199254740991) AND
  (charge_coin_units IS NULL OR charge_coin_units BETWEEN 0 AND 9007199254740991) AND
  (refund_coin_units IS NULL OR refund_coin_units BETWEEN 0 AND 9007199254740991) AND
  (host_earnings_coin_units IS NULL OR host_earnings_coin_units BETWEEN 0 AND 9007199254740991) AND
  (game_value_multiplier_bps IS NULL OR game_value_multiplier_bps BETWEEN 10000 AND 12500) AND
  (demand_multiplier_bps IS NULL OR demand_multiplier_bps BETWEEN 10000 AND 12000) AND
  (demand_reservations_15m IS NULL OR demand_reservations_15m BETWEEN 0 AND 2147483647) AND
  (host_share_basis_points IS NULL OR host_share_basis_points BETWEEN 0 AND 10000) AND
  (platform_fee_basis_points IS NULL OR platform_fee_basis_points BETWEEN 0 AND 10000) AND
  (currency_code <> 'COIN' OR (
    rate_coin_units_per_hour IS NOT NULL AND base_rate_coin_units_per_hour IS NOT NULL AND prepay_coin_units IS NOT NULL AND
    game_value_multiplier_bps IS NOT NULL AND demand_multiplier_bps IS NOT NULL AND
    demand_reservations_15m IS NOT NULL AND host_share_basis_points IS NOT NULL AND
    platform_fee_basis_points IS NOT NULL AND
    host_share_basis_points + platform_fee_basis_points = 10000
  ))
);
ALTER TABLE payment_orders DROP CONSTRAINT IF EXISTS payment_orders_amount_coin_units_check;
ALTER TABLE payment_orders ADD CONSTRAINT payment_orders_amount_coin_units_check
  CHECK (amount_coin_units IS NULL OR amount_coin_units BETWEEN 0 AND 9007199254740991);

UPDATE sessions s SET currency_code=CASE WHEN o.provider='coins' OR o.provider='free' THEN 'COIN'
    WHEN o.provider IN ('razorpay','mock') THEN 'INR' ELSE s.currency_code END,
  rate_coin_units_per_hour=CASE WHEN o.provider='coins' THEN s.rate_per_hour_paise
    WHEN o.provider='free' THEN 0 ELSE s.rate_coin_units_per_hour END,
  base_rate_coin_units_per_hour=CASE WHEN o.provider='coins' THEN s.rate_per_hour_paise
    WHEN o.provider='free' THEN 0 ELSE s.base_rate_coin_units_per_hour END,
  prepay_coin_units=CASE WHEN o.provider='coins' THEN s.prepay_amount_paise
    WHEN o.provider='free' THEN 0 ELSE s.prepay_coin_units END,
  charge_coin_units=CASE WHEN o.provider='coins' THEN s.charge_amount_paise ELSE s.charge_coin_units END,
  refund_coin_units=CASE WHEN o.provider='coins' THEN s.refund_amount_paise ELSE s.refund_coin_units END,
  host_earnings_coin_units=CASE WHEN o.provider='coins' THEN s.host_earnings_paise ELSE s.host_earnings_coin_units END,
  game_value_multiplier_bps=CASE WHEN o.provider='coins' OR o.provider='free' THEN 10000 ELSE NULL END,
  demand_multiplier_bps=CASE WHEN o.provider='coins' OR o.provider='free' THEN 10000 ELSE NULL END,
  demand_reservations_15m=CASE WHEN o.provider='coins' OR o.provider='free' THEN 0 ELSE NULL END,
  host_share_basis_points=CASE WHEN o.provider='coins' OR o.provider='free' THEN 10000 ELSE NULL END,
  platform_fee_basis_points=CASE WHEN o.provider='coins' OR o.provider='free' THEN 0 ELSE NULL END
  FROM payment_orders o WHERE o.session_id=s.id;
UPDATE payment_orders SET amount_coin_units=amount_paise WHERE provider='coins' AND amount_coin_units IS NULL;

CREATE TABLE IF NOT EXISTS coin_treasury_accounts (
  id smallint PRIMARY KEY CHECK (id=1),
  created_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO coin_treasury_accounts(id) VALUES(1) ON CONFLICT(id) DO NOTHING;

CREATE TABLE IF NOT EXISTS coin_treasury_ledger (
  id uuid PRIMARY KEY,
  delta bigint NOT NULL CHECK (delta BETWEEN -9007199254740991 AND 9007199254740991 AND delta<>0),
  kind text NOT NULL CHECK (kind IN ('seed','grant','session_fee')),
  grant_id uuid REFERENCES coin_grants(id),
  session_id uuid REFERENCES sessions(id),
  idempotency_key text NOT NULL UNIQUE,
  actor_token_hash text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((kind='seed' AND grant_id IS NULL AND session_id IS NULL AND delta>0)
      OR (kind='grant' AND grant_id IS NOT NULL AND session_id IS NULL AND delta<0)
      OR (kind='session_fee' AND grant_id IS NULL AND session_id IS NOT NULL AND delta>0))
);
CREATE UNIQUE INDEX IF NOT EXISTS coin_treasury_grant_idx ON coin_treasury_ledger(grant_id) WHERE grant_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS coin_treasury_session_fee_idx ON coin_treasury_ledger(session_id) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS coin_treasury_created_idx ON coin_treasury_ledger(created_at DESC);

ALTER TABLE coin_grants ADD COLUMN IF NOT EXISTS source text NOT NULL DEFAULT 'admin'
  CHECK (source IN ('admin','invite'));
ALTER TABLE coin_grants ADD COLUMN IF NOT EXISTS invite_id uuid;
CREATE UNIQUE INDEX IF NOT EXISTS coin_grants_invite_idx ON coin_grants(invite_id) WHERE invite_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS coin_invites (
  id uuid PRIMARY KEY,
  invite_code_hash text NOT NULL UNIQUE CHECK (invite_code_hash ~ '^[0-9a-f]{64}$'),
  invitee_email text NOT NULL CHECK (invitee_email=lower(invitee_email)),
  amount_coin_units bigint NOT NULL CHECK (amount_coin_units=3000),
  reason text NOT NULL CHECK (length(reason) BETWEEN 8 AND 240),
  idempotency_key uuid NOT NULL UNIQUE,
  actor_token_hash text NOT NULL,
  expires_at timestamptz NOT NULL,
  revoked_at timestamptz,
  claimed_by uuid REFERENCES users(id),
  claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((claimed_by IS NULL)=(claimed_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS coin_invites_one_open_email_idx ON coin_invites(invitee_email)
  WHERE revoked_at IS NULL AND claimed_at IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS coin_invites_one_claim_per_user_idx ON coin_invites(claimed_by)
  WHERE claimed_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS coin_invites_expiry_idx ON coin_invites(expires_at);
ALTER TABLE coin_grants DROP CONSTRAINT IF EXISTS coin_grants_invite_fk;
ALTER TABLE coin_grants ADD CONSTRAINT coin_grants_invite_fk FOREIGN KEY (invite_id) REFERENCES coin_invites(id);

CREATE TABLE IF NOT EXISTS game_reference_price_events (
  id uuid PRIMARY KEY,
  game_id uuid NOT NULL REFERENCES games(id),
  reference_price_coin_units bigint,
  reason text NOT NULL CHECK (length(reason) BETWEEN 8 AND 240),
  actor_token_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (reference_price_coin_units IS NULL OR reference_price_coin_units BETWEEN 0 AND 1000000000)
);

-- The audited starter pool is a one-time explicit issuance. Old grants are debited from
-- it during migration so balances and the finite pool reconcile without editing history.
DO $$
BEGIN
  IF coalesce((SELECT sum(amount) FROM coin_grants),0)>300000 THEN
    RAISE EXCEPTION 'Existing coin grants exceed the authorized 3,000-coin treasury seed; migration stopped for manual reconciliation';
  END IF;
END;
$$;
INSERT INTO coin_treasury_ledger(id,delta,kind,idempotency_key)
  VALUES('01100000-0000-4000-8000-000000000001',300000,'seed','coin-pilot-seed-v1')
  ON CONFLICT(idempotency_key) DO NOTHING;
INSERT INTO coin_treasury_ledger(id,delta,kind,grant_id,idempotency_key,actor_token_hash,created_at)
  SELECT gen_random_uuid(),-g.amount,'grant',g.id,'historical-grant:'||g.id::text,g.actor_token_hash,g.created_at
  FROM coin_grants g
  WHERE NOT EXISTS (SELECT 1 FROM coin_treasury_ledger t WHERE t.grant_id=g.id);

CREATE OR REPLACE FUNCTION reject_coin_treasury_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'coin treasury ledger is append only' USING ERRCODE = '55000';
END;
$$;

CREATE OR REPLACE FUNCTION reject_game_reference_price_event_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'game reference price audit is append only' USING ERRCODE = '55000';
END;
$$;
DROP TRIGGER IF EXISTS game_reference_price_events_append_only ON game_reference_price_events;
CREATE TRIGGER game_reference_price_events_append_only BEFORE UPDATE OR DELETE ON game_reference_price_events
  FOR EACH ROW EXECUTE FUNCTION reject_game_reference_price_event_mutation();
DROP TRIGGER IF EXISTS coin_treasury_append_only ON coin_treasury_ledger;
CREATE TRIGGER coin_treasury_append_only BEFORE UPDATE OR DELETE ON coin_treasury_ledger
  FOR EACH ROW EXECUTE FUNCTION reject_coin_treasury_mutation();

CREATE OR REPLACE FUNCTION validate_coin_treasury_entry() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_amount bigint;
  v_charge bigint;
  v_host bigint;
  v_provider text;
  v_host_share_bps integer;
  v_expected_host bigint;
  v_balance bigint;
BEGIN
  IF NEW.kind='seed' THEN
    IF NEW.delta<>300000 OR NEW.idempotency_key<>'coin-pilot-seed-v1' THEN
      RAISE EXCEPTION 'coin treasury seed must match the authorized pilot issuance' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.kind='grant' THEN
    SELECT amount INTO v_amount FROM coin_grants WHERE id=NEW.grant_id;
    IF v_amount IS NULL OR NEW.delta<>-v_amount THEN
      RAISE EXCEPTION 'coin treasury grant debit does not match grant' USING ERRCODE='23514';
    END IF;
    IF (SELECT count(*) FROM coin_treasury_ledger WHERE grant_id=NEW.grant_id)<>1 THEN
      RAISE EXCEPTION 'coin grant must have one treasury debit' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.kind='session_fee' THEN
    SELECT po.provider,s.charge_coin_units,s.host_earnings_coin_units,s.host_share_basis_points
      INTO v_provider,v_charge,v_host,v_host_share_bps FROM sessions s
      JOIN payment_orders po ON po.session_id=s.id WHERE s.id=NEW.session_id;
    v_expected_host := (v_charge / 10000) * v_host_share_bps + ((v_charge % 10000) * v_host_share_bps) / 10000;
    IF v_provider<>'coins' OR v_charge IS NULL OR v_host IS NULL OR
      v_host_share_bps IS NULL OR v_host<>v_expected_host OR NEW.delta<>v_charge-v_host THEN
      RAISE EXCEPTION 'coin settlement fee does not match the locked integer share split' USING ERRCODE='23514';
    END IF;
    IF (SELECT count(*) FROM coin_treasury_ledger WHERE session_id=NEW.session_id)<>1 THEN
      RAISE EXCEPTION 'coin session must have one treasury fee entry' USING ERRCODE='23514';
    END IF;
  END IF;
  SELECT coalesce(sum(delta),0) INTO v_balance FROM coin_treasury_ledger;
  IF v_balance<0 THEN
    RAISE EXCEPTION 'coin treasury pool is depleted' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS coin_treasury_validate_deferred ON coin_treasury_ledger;
CREATE CONSTRAINT TRIGGER coin_treasury_validate_deferred AFTER INSERT ON coin_treasury_ledger
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_coin_treasury_entry();

CREATE OR REPLACE FUNCTION validate_coin_ledger_entry() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_sender uuid;
  v_recipient uuid;
  v_transfer_amount bigint;
  v_transfer_count integer;
  v_transfer_sum bigint;
  v_sent_count integer;
  v_received_count integer;
  v_sent_amount bigint;
  v_received_amount bigint;
  v_grant_recipient uuid;
  v_grant_amount bigint;
  v_player uuid;
  v_host uuid;
  v_reserved bigint;
  v_spend bigint;
  v_credits bigint;
  v_fees bigint;
  v_spend_rows integer;
  v_settlement_status text;
BEGIN
  IF NEW.transfer_id IS NOT NULL THEN
    SELECT sender_id, recipient_id, amount INTO v_sender, v_recipient, v_transfer_amount
      FROM coin_transfers WHERE id = NEW.transfer_id;
    SELECT count(*), coalesce(sum(delta), 0),
      count(*) FILTER (WHERE kind = 'transfer_sent' AND user_id = v_sender AND delta < 0),
      count(*) FILTER (WHERE kind = 'transfer_received' AND user_id = v_recipient AND delta > 0),
      coalesce(sum(-delta) FILTER (WHERE kind = 'transfer_sent' AND user_id = v_sender AND delta < 0), 0),
      coalesce(sum(delta) FILTER (WHERE kind = 'transfer_received' AND user_id = v_recipient AND delta > 0), 0)
      INTO v_transfer_count, v_transfer_sum, v_sent_count, v_received_count, v_sent_amount, v_received_amount
      FROM coin_ledger WHERE transfer_id = NEW.transfer_id;
    IF v_sender IS NULL OR v_transfer_count <> 2 OR v_transfer_sum <> 0
      OR v_sent_count <> 1 OR v_received_count <> 1
      OR v_sent_amount <> v_transfer_amount OR v_received_amount <> v_transfer_amount THEN
      RAISE EXCEPTION 'coin transfer ledger pair is inconsistent' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.grant_id IS NOT NULL THEN
    SELECT recipient_id, amount INTO v_grant_recipient, v_grant_amount FROM coin_grants WHERE id = NEW.grant_id;
    IF v_grant_recipient IS NULL OR NEW.user_id <> v_grant_recipient OR NEW.delta <> v_grant_amount THEN
      RAISE EXCEPTION 'coin grant ledger entry is inconsistent' USING ERRCODE = '23514';
    END IF;
    IF (SELECT count(*) FROM coin_ledger WHERE grant_id=NEW.grant_id)<>1 OR
       (SELECT count(*) FROM coin_treasury_ledger WHERE grant_id=NEW.grant_id)<>1 THEN
      RAISE EXCEPTION 'coin grant must reconcile user and treasury ledgers' USING ERRCODE='23514';
    END IF;
  ELSIF NEW.session_id IS NOT NULL THEN
    SELECT s.player_id,m.owner_id,coalesce(s.prepay_coin_units,s.prepay_amount_paise),s.settlement_status
      INTO v_player,v_host,v_reserved,v_settlement_status
      FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE s.id=NEW.session_id;
    SELECT count(*) FILTER (WHERE kind='session_spend' AND user_id=v_player AND delta<0),
      coalesce(sum(-delta) FILTER (WHERE kind='session_spend' AND user_id=v_player),0),
      coalesce(sum(delta) FILTER (WHERE kind IN ('session_refund','session_earn') AND delta>0),0)
      INTO v_spend_rows,v_spend,v_credits FROM coin_ledger WHERE session_id=NEW.session_id;
    SELECT coalesce(sum(delta),0) INTO v_fees FROM coin_treasury_ledger
      WHERE session_id=NEW.session_id AND kind='session_fee';
    IF v_player IS NULL OR v_spend_rows<>1 OR v_spend<=0 OR v_spend<>v_reserved OR v_credits+v_fees>v_spend THEN
      RAISE EXCEPTION 'coin session credits exceed its reserved debit' USING ERRCODE='23514';
    END IF;
    IF NEW.kind IN ('session_spend','session_refund') AND NEW.user_id<>v_player THEN
      RAISE EXCEPTION 'coin session player ledger owner is inconsistent' USING ERRCODE='23514';
    ELSIF NEW.kind='session_earn' AND NEW.user_id<>v_host THEN
      RAISE EXCEPTION 'coin session host ledger owner is inconsistent' USING ERRCODE='23514';
    END IF;
    IF v_settlement_status='settled' AND v_credits+v_fees<>v_spend THEN
      RAISE EXCEPTION 'settled coin reservation does not reconcile exactly' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

DO $$
DECLARE app_table text;
BEGIN
  FOREACH app_table IN ARRAY ARRAY['coin_treasury_accounts','coin_treasury_ledger','coin_invites','game_reference_price_events'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY',app_table);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I FROM anon',app_table);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I FROM authenticated',app_table);
    END IF;
    EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I FROM PUBLIC',app_table);
  END LOOP;
END;
$$;
