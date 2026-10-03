-- New coin reservations snapshot their billing model so in-flight legacy hourly
-- sessions keep their original settlement behavior during rollout.
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS coin_pricing_mode text;
ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_coin_pricing_mode_check;
ALTER TABLE sessions ADD CONSTRAINT sessions_coin_pricing_mode_check
  CHECK (coin_pricing_mode IS NULL OR coin_pricing_mode='fixed_per_session');
COMMENT ON COLUMN sessions.coin_pricing_mode IS
  'NULL marks a legacy hourly session; fixed_per_session uses prepay_coin_units as the locked flat session price.';

-- A locked quote cannot be rewritten after it has been reserved.
CREATE OR REPLACE FUNCTION reject_coin_session_quote_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.coin_pricing_mode IS DISTINCT FROM NEW.coin_pricing_mode OR
     OLD.prepay_coin_units IS DISTINCT FROM NEW.prepay_coin_units THEN
    RAISE EXCEPTION 'coin session quote is immutable' USING ERRCODE='55000';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS sessions_coin_quote_immutable ON sessions;
CREATE TRIGGER sessions_coin_quote_immutable
  BEFORE UPDATE OF coin_pricing_mode,prepay_coin_units ON sessions
  FOR EACH ROW EXECUTE FUNCTION reject_coin_session_quote_mutation();

-- The owner of a PC cannot receive a session earning from their own account.
CREATE OR REPLACE FUNCTION reject_coin_session_self_earning() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_player uuid;
  v_host uuid;
BEGIN
  IF NEW.kind='session_earn' AND NEW.session_id IS NOT NULL THEN
    SELECT s.player_id,m.owner_id INTO v_player,v_host
      FROM sessions s JOIN machines m ON m.id=s.machine_id WHERE s.id=NEW.session_id;
    IF v_player IS NOT NULL AND v_player=v_host THEN
      RAISE EXCEPTION 'coin session owner cannot earn from their own PC' USING ERRCODE='23514';
    END IF;
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS coin_ledger_no_self_earning ON coin_ledger;
CREATE TRIGGER coin_ledger_no_self_earning BEFORE INSERT ON coin_ledger
  FOR EACH ROW EXECUTE FUNCTION reject_coin_session_self_earning();

-- Keep the existing deferred ledger checks and additionally require every newly
-- settled fixed-price session to charge the full hold after confirmed playback,
-- or refund the full hold with no earning when playback failed or never arrived.
CREATE OR REPLACE FUNCTION validate_fixed_coin_session_settlement() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  v_player uuid;
  v_host uuid;
  v_pricing_mode text;
  v_reserved bigint;
  v_charge bigint;
  v_refund bigint;
  v_host_earnings bigint;
  v_playback_ready timestamptz;
  v_end_reason text;
  v_settlement_status text;
  v_provider text;
  v_spend_rows integer;
  v_spent bigint;
  v_refunded bigint;
  v_earned bigint;
  v_fees bigint;
  v_expected_charge bigint;
BEGIN
  SELECT s.player_id,m.owner_id,s.coin_pricing_mode,s.prepay_coin_units,s.charge_coin_units,
      s.refund_coin_units,s.host_earnings_coin_units,s.player_playback_ready_at,s.end_reason,
      s.settlement_status,o.provider
    INTO v_player,v_host,v_pricing_mode,v_reserved,v_charge,v_refund,v_host_earnings,
      v_playback_ready,v_end_reason,v_settlement_status,v_provider
    FROM sessions s JOIN machines m ON m.id=s.machine_id
    LEFT JOIN payment_orders o ON o.session_id=s.id WHERE s.id=NEW.session_id;
  IF v_pricing_mode IS DISTINCT FROM 'fixed_per_session' OR v_settlement_status<>'settled' THEN
    RETURN NULL;
  END IF;

  SELECT count(*) FILTER (WHERE kind='session_spend' AND user_id=v_player AND delta<0),
      coalesce(sum(-delta) FILTER (WHERE kind='session_spend' AND user_id=v_player),0),
      coalesce(sum(delta) FILTER (WHERE kind='session_refund' AND user_id=v_player AND delta>0),0),
      coalesce(sum(delta) FILTER (WHERE kind='session_earn' AND user_id=v_host AND delta>0),0)
    INTO v_spend_rows,v_spent,v_refunded,v_earned
    FROM coin_ledger WHERE session_id=NEW.session_id;
  SELECT coalesce(sum(delta),0) INTO v_fees FROM coin_treasury_ledger
    WHERE session_id=NEW.session_id AND kind='session_fee';

  IF v_provider IS DISTINCT FROM 'coins' OR v_player IS NULL OR v_host IS NULL OR v_player=v_host OR
     v_spend_rows<>1 OR v_spent<>v_reserved THEN
    RAISE EXCEPTION 'fixed coin session does not have one matching player hold' USING ERRCODE='23514';
  END IF;

  v_expected_charge := CASE
    WHEN v_playback_ready IS NOT NULL AND coalesce(v_end_reason,'') NOT IN
      ('host_fault','host_stop','host_disconnected','startup_timeout','connection_failed') THEN v_spent
    ELSE 0
  END;
  IF v_charge IS DISTINCT FROM v_expected_charge OR v_refund IS DISTINCT FROM v_spent-v_expected_charge OR
     v_refunded<>v_spent-v_expected_charge OR v_host_earnings IS DISTINCT FROM v_expected_charge OR
     v_earned<>v_expected_charge OR v_fees<>0 THEN
    RAISE EXCEPTION 'fixed coin session charge, refund, or host earning is inconsistent' USING ERRCODE='23514';
  END IF;
  RETURN NULL;
END;
$$;
DROP TRIGGER IF EXISTS coin_ledger_validate_fixed_session_deferred ON coin_ledger;
CREATE CONSTRAINT TRIGGER coin_ledger_validate_fixed_session_deferred
  AFTER INSERT ON coin_ledger DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validate_fixed_coin_session_settlement();
