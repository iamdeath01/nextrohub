ALTER TABLE games ADD COLUMN IF NOT EXISTS gameplay_mode text NOT NULL DEFAULT 'unknown';
ALTER TABLE games ADD COLUMN IF NOT EXISTS library_hidden boolean NOT NULL DEFAULT false;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint
    WHERE conrelid = 'games'::regclass AND conname = 'games_gameplay_mode_check'
  ) THEN
    ALTER TABLE games ADD CONSTRAINT games_gameplay_mode_check
      CHECK (gameplay_mode IN ('unknown', 'offline', 'online'));
  END IF;
END $$;

UPDATE games SET gameplay_mode = CASE
  WHEN regexp_replace(lower(title), '[^a-z0-9]', '', 'g') IN (
    're9', 'residentevilrequiem', 'residentevil9requiem',
    'aplaguetalerequiem', 'pragmata', 'sims4', 'thesims4'
  ) THEN 'offline'
  WHEN regexp_replace(lower(title), '[^a-z0-9]', '', 'g') IN ('warframe', 'valorant') THEN 'online'
  ELSE gameplay_mode
END;

-- Existing sessions and their payment/coin history remain intact. This only
-- prevents future discovery and reservations from using known online titles.
UPDATE installations i SET enabled = false
FROM games g
WHERE g.id = i.game_id AND g.gameplay_mode = 'online' AND i.enabled;

-- Keep online personal titles recoverable by their owner without showing them
-- in the normal personal library.
UPDATE games SET library_hidden = true
WHERE personal_only AND gameplay_mode = 'online' AND NOT library_hidden;
