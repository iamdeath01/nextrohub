-- Record every explicit addition to coin supply and tie it to its grant and treasury rows.
CREATE TABLE coin_issuances (
  id uuid PRIMARY KEY,
  recipient_id uuid NOT NULL REFERENCES users(id),
  units bigint NOT NULL CHECK (units BETWEEN 1 AND 1000000000),
  reason text NOT NULL CHECK (length(reason) BETWEEN 8 AND 240),
  source text NOT NULL CHECK (source IN ('signup','operator')),
  idempotency_key text NOT NULL UNIQUE CHECK (length(idempotency_key) BETWEEN 8 AND 200),
  created_at timestamptz NOT NULL DEFAULT now(),
  CHECK (source<>'signup' OR (units=10000 AND idempotency_key='signup-starter-v1:'||recipient_id::text))
);
CREATE UNIQUE INDEX coin_issuances_one_signup_per_user_idx ON coin_issuances(recipient_id) WHERE source='signup';

ALTER TABLE coin_grants ADD COLUMN issuance_id uuid UNIQUE REFERENCES coin_issuances(id);
ALTER TABLE coin_grants DROP CONSTRAINT IF EXISTS coin_grants_source_check;
ALTER TABLE coin_grants ADD CONSTRAINT coin_grants_source_check CHECK (source IN ('admin','invite','signup','operator'));
ALTER TABLE coin_grants ADD CONSTRAINT coin_grants_issuance_source_check CHECK (
  (source='admin' AND invite_id IS NULL AND issuance_id IS NULL) OR
  (source='invite' AND invite_id IS NOT NULL AND issuance_id IS NULL) OR
  (source IN ('signup','operator') AND invite_id IS NULL AND issuance_id IS NOT NULL)
);

ALTER TABLE coin_treasury_ledger ADD COLUMN issuance_id uuid REFERENCES coin_issuances(id);
DO $$
DECLARE constraint_row record;
BEGIN
  FOR constraint_row IN
    SELECT conname FROM pg_constraint
    WHERE conrelid='coin_treasury_ledger'::regclass AND contype='c'
      AND pg_get_constraintdef(oid) LIKE '%grant_id%'
      AND pg_get_constraintdef(oid) LIKE '%session_id%'
      AND pg_get_constraintdef(oid) LIKE '%kind%'
  LOOP
    EXECUTE format('ALTER TABLE coin_treasury_ledger DROP CONSTRAINT %I',constraint_row.conname);
  END LOOP;
END;
$$;
ALTER TABLE coin_treasury_ledger ADD CONSTRAINT coin_treasury_ledger_shape_check CHECK (
  (kind='seed' AND grant_id IS NULL AND session_id IS NULL AND delta>0) OR
  (kind='grant' AND grant_id IS NOT NULL AND session_id IS NULL AND delta<0) OR
  (kind='session_fee' AND grant_id IS NULL AND session_id IS NOT NULL AND delta>0 AND issuance_id IS NULL)
);
CREATE UNIQUE INDEX coin_treasury_issuance_credit_idx ON coin_treasury_ledger(issuance_id)
  WHERE kind='seed' AND issuance_id IS NOT NULL;
CREATE UNIQUE INDEX coin_treasury_issuance_debit_idx ON coin_treasury_ledger(issuance_id)
  WHERE kind='grant' AND issuance_id IS NOT NULL;

CREATE OR REPLACE FUNCTION reject_coin_issuance_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'coin issuance ledger is append only' USING ERRCODE='55000';
END;
$$;
CREATE TRIGGER coin_issuances_append_only BEFORE UPDATE OR DELETE ON coin_issuances
  FOR EACH ROW EXECUTE FUNCTION reject_coin_issuance_mutation();

CREATE OR REPLACE FUNCTION validate_coin_issuance_entry() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_count integer;
  v_grant_id uuid;
BEGIN
  SELECT count(*) INTO v_count FROM coin_treasury_ledger
    WHERE issuance_id=NEW.id AND kind='seed' AND delta=NEW.units AND idempotency_key=NEW.idempotency_key;
  IF v_count<>1 THEN
    RAISE EXCEPTION 'coin issuance must have one exact treasury credit' USING ERRCODE='23514';
  END IF;

  SELECT count(*),min(id::text)::uuid INTO v_count,v_grant_id FROM coin_grants
    WHERE issuance_id=NEW.id AND recipient_id=NEW.recipient_id AND amount=NEW.units
      AND reason=NEW.reason AND source=NEW.source;
  IF v_count<>1 THEN
    RAISE EXCEPTION 'coin issuance must have one matching recipient grant' USING ERRCODE='23514';
  END IF;
  IF (SELECT count(*) FROM coin_ledger WHERE grant_id=v_grant_id AND user_id=NEW.recipient_id
      AND kind='promotional_grant' AND delta=NEW.units)<>1 THEN
    RAISE EXCEPTION 'coin issuance grant must have one exact user ledger entry' USING ERRCODE='23514';
  END IF;
  IF (SELECT count(*) FROM coin_treasury_ledger WHERE issuance_id=NEW.id AND kind='grant'
      AND grant_id=v_grant_id AND delta=-NEW.units AND idempotency_key='grant:'||v_grant_id::text)<>1 THEN
    RAISE EXCEPTION 'coin issuance grant must have one linked treasury debit' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER coin_issuances_validate_deferred AFTER INSERT ON coin_issuances
  DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION validate_coin_issuance_entry();

CREATE OR REPLACE FUNCTION validate_coin_treasury_entry() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_amount bigint;
  v_grant_issuance_id uuid;
  v_issuance_units bigint;
  v_issuance_key text;
  v_charge bigint;
  v_host bigint;
  v_provider text;
  v_host_share_bps integer;
  v_expected_host bigint;
  v_balance bigint;
BEGIN
  IF NEW.kind='seed' THEN
    IF NEW.issuance_id IS NULL THEN
      IF NEW.delta<>300000 OR NEW.idempotency_key<>'coin-pilot-seed-v1' THEN
        RAISE EXCEPTION 'coin treasury seed must match the authorized pilot issuance or a recorded coin issuance' USING ERRCODE='23514';
      END IF;
    ELSE
      SELECT units,idempotency_key INTO v_issuance_units,v_issuance_key
        FROM coin_issuances WHERE id=NEW.issuance_id;
      IF v_issuance_units IS NULL OR NEW.delta<>v_issuance_units OR NEW.idempotency_key<>v_issuance_key THEN
        RAISE EXCEPTION 'coin treasury seed must match its exact coin issuance record' USING ERRCODE='23514';
      END IF;
    END IF;
  ELSIF NEW.kind='grant' THEN
    SELECT amount,issuance_id INTO v_amount,v_grant_issuance_id FROM coin_grants WHERE id=NEW.grant_id;
    IF v_amount IS NULL OR NEW.delta<>-v_amount OR NEW.issuance_id IS DISTINCT FROM v_grant_issuance_id THEN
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

DO $$
DECLARE app_table text;
BEGIN
  ALTER TABLE coin_issuances ENABLE ROW LEVEL SECURITY;
  FOREACH app_table IN ARRAY ARRAY['coin_issuances'] LOOP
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
