-- Keep every API-visible coin unit within the exact integer range supported by JavaScript.
ALTER TABLE coin_transfers DROP CONSTRAINT IF EXISTS coin_transfers_amount_check;
ALTER TABLE coin_transfers ADD CONSTRAINT coin_transfers_amount_check
  CHECK (amount BETWEEN 1 AND 9007199254740991);
ALTER TABLE coin_grants DROP CONSTRAINT IF EXISTS coin_grants_amount_check;
ALTER TABLE coin_grants ADD CONSTRAINT coin_grants_amount_check
  CHECK (amount BETWEEN 1 AND 9007199254740991);
ALTER TABLE coin_ledger DROP CONSTRAINT IF EXISTS coin_ledger_delta_check;
ALTER TABLE coin_ledger ADD CONSTRAINT coin_ledger_delta_check
  CHECK (delta BETWEEN -9007199254740991 AND 9007199254740991);

CREATE OR REPLACE FUNCTION reject_coin_ledger_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'coin ledger is append only' USING ERRCODE = '55000';
END;
$$;

DROP TRIGGER IF EXISTS coin_ledger_append_only ON coin_ledger;
CREATE TRIGGER coin_ledger_append_only
  BEFORE UPDATE OR DELETE ON coin_ledger
  FOR EACH ROW EXECUTE FUNCTION reject_coin_ledger_mutation();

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
  v_spend_rows integer;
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
  ELSIF NEW.session_id IS NOT NULL THEN
    SELECT s.player_id, m.owner_id, s.prepay_amount_paise INTO v_player, v_host, v_reserved
      FROM sessions s JOIN machines m ON m.id = s.machine_id WHERE s.id = NEW.session_id;
    SELECT count(*) FILTER (WHERE kind = 'session_spend' AND user_id = v_player AND delta < 0),
      coalesce(sum(-delta) FILTER (WHERE kind = 'session_spend' AND user_id = v_player), 0),
      coalesce(sum(delta) FILTER (WHERE kind IN ('session_refund','session_earn') AND delta > 0), 0)
      INTO v_spend_rows, v_spend, v_credits
      FROM coin_ledger WHERE session_id = NEW.session_id;
    IF v_player IS NULL OR v_spend_rows <> 1 OR v_spend <= 0 OR v_spend <> v_reserved OR v_credits > v_spend THEN
      RAISE EXCEPTION 'coin session credits exceed its reserved debit' USING ERRCODE = '23514';
    END IF;
    IF NEW.kind IN ('session_spend','session_refund') AND NEW.user_id <> v_player THEN
      RAISE EXCEPTION 'coin session player ledger owner is inconsistent' USING ERRCODE = '23514';
    ELSIF NEW.kind = 'session_earn' AND NEW.user_id <> v_host THEN
      RAISE EXCEPTION 'coin session host ledger owner is inconsistent' USING ERRCODE = '23514';
    END IF;
  END IF;
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS coin_ledger_validate_deferred ON coin_ledger;
CREATE CONSTRAINT TRIGGER coin_ledger_validate_deferred
  AFTER INSERT ON coin_ledger
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW EXECUTE FUNCTION validate_coin_ledger_entry();
