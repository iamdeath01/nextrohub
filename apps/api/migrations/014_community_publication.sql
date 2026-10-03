ALTER TABLE games ADD COLUMN IF NOT EXISTS community_published boolean NOT NULL DEFAULT false;

CREATE INDEX IF NOT EXISTS games_community_publication_idx
  ON games(gameplay_mode, library_hidden, rights_status)
  WHERE personal_only AND community_published;
