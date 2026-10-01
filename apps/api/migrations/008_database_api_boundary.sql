-- The browser uses the Fastify API only. Supabase's anon/authenticated Data API roles
-- must not read or mutate account, rental, payment, or wallet data directly.
DO $$
DECLARE
  app_table text;
  app_tables text[] := ARRAY[
    'users','auth_sessions','machines','installations','games','sessions',
    'payment_orders','payment_events','host_payout_accounts','earnings',
    'coin_transfers','coin_grants','coin_ledger'
  ];
BEGIN
  FOREACH app_table IN ARRAY app_tables LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', app_table);
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I FROM anon', app_table);
    END IF;
    IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN
      EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I FROM authenticated', app_table);
    END IF;
    EXECUTE format('REVOKE ALL PRIVILEGES ON TABLE %I FROM PUBLIC', app_table);
  END LOOP;
END;
$$;

CREATE OR REPLACE FUNCTION validate_coin_user_balance() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_balance numeric;
BEGIN
  -- Serialize ledger mutations by account, including writes outside API code.
  PERFORM id FROM users WHERE id=NEW.user_id FOR UPDATE;
  SELECT coalesce(sum(delta), 0) INTO v_balance FROM coin_ledger WHERE user_id=NEW.user_id;
  IF v_balance < 0 OR v_balance > 9007199254740991 THEN
    RAISE EXCEPTION 'coin balance is outside the supported range' USING ERRCODE = '23514';
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS coin_ledger_validate_balance ON coin_ledger;
CREATE CONSTRAINT TRIGGER coin_ledger_validate_balance
  AFTER INSERT ON coin_ledger
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validate_coin_user_balance();
