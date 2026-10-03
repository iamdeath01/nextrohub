-- Raise historical accounts to the launch balance floor and give the designated
-- owner account its launch balance. These are explicit operator issuances, so the
-- user grant, supply credit, and treasury debit remain fully auditable.
DO $$
DECLARE
  recipient record;
  current_units numeric;
  target_units bigint;
  grant_units bigint;
  issuance_id uuid;
  grant_id uuid;
  issuance_key text;
  issuance_reason text;
  migration_actor_hash text := 'de3f2fd6499883e1e9211de774b5715418b186963cae03b456854846893e6ae1';
BEGIN
  PERFORM id FROM coin_treasury_accounts WHERE id=1 FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Coin treasury account is missing; account balance migration cannot proceed';
  END IF;

  FOR recipient IN SELECT id,email FROM users ORDER BY id FOR UPDATE LOOP
    target_units := CASE WHEN lower(recipient.email)='upgratesleet704@gmail.com' THEN 999900 ELSE 10000 END;
    SELECT coalesce(sum(delta),0) INTO current_units FROM coin_ledger WHERE user_id=recipient.id;
    IF current_units<0 THEN
      RAISE EXCEPTION 'Coin ledger balance is negative for user %; account balance migration stopped',recipient.id;
    END IF;
    issuance_key := 'launch-balance-v1:'||recipient.id::text;
    IF current_units>=target_units OR EXISTS(
      SELECT 1 FROM coin_issuances WHERE idempotency_key=issuance_key AND recipient_id=recipient.id
    ) THEN
      CONTINUE;
    END IF;

    grant_units := target_units-current_units;
    issuance_id := gen_random_uuid();
    grant_id := gen_random_uuid();
    issuance_reason := CASE WHEN lower(recipient.email)='upgratesleet704@gmail.com'
      THEN 'Owner launch coin allocation' ELSE 'Existing account minimum coin allocation' END;

    INSERT INTO coin_issuances(id,recipient_id,units,reason,source,idempotency_key)
      VALUES(issuance_id,recipient.id,grant_units,issuance_reason,'operator',issuance_key);
    INSERT INTO coin_treasury_ledger(id,delta,kind,issuance_id,idempotency_key,actor_token_hash)
      VALUES(gen_random_uuid(),grant_units,'seed',issuance_id,issuance_key,migration_actor_hash);
    INSERT INTO coin_grants(id,recipient_id,amount,reason,idempotency_key,actor_token_hash,source,issuance_id)
      VALUES(grant_id,recipient.id,grant_units,issuance_reason,grant_id,
        migration_actor_hash,'operator',issuance_id);
    INSERT INTO coin_ledger(id,user_id,delta,kind,grant_id)
      VALUES(gen_random_uuid(),recipient.id,grant_units,'promotional_grant',grant_id);
    INSERT INTO coin_treasury_ledger(id,delta,kind,grant_id,issuance_id,idempotency_key,actor_token_hash)
      VALUES(gen_random_uuid(),-grant_units,'grant',grant_id,issuance_id,'grant:'||grant_id::text,migration_actor_hash);
  END LOOP;
END;
$$;
