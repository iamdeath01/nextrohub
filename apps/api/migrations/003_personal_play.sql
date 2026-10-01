ALTER TABLE games ADD COLUMN IF NOT EXISTS personal_only boolean NOT NULL DEFAULT false;
ALTER TABLE machines ADD COLUMN IF NOT EXISTS personal_only boolean NOT NULL DEFAULT false;

DROP INDEX IF EXISTS games_title_idx;
CREATE UNIQUE INDEX IF NOT EXISTS games_public_title_idx ON games(lower(title)) WHERE NOT personal_only;
CREATE UNIQUE INDEX IF NOT EXISTS games_personal_title_idx ON games(created_by,lower(title)) WHERE personal_only;
