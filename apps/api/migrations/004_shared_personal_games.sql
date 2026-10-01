ALTER TABLE games ADD COLUMN IF NOT EXISTS shared_free boolean NOT NULL DEFAULT false;
ALTER TABLE games ADD CONSTRAINT games_shared_free_personal_check
  CHECK (NOT shared_free OR (personal_only AND is_demo_free AND created_by IS NOT NULL));
