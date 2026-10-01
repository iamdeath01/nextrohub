-- Public catalog titles remain globally unique. Private installations are unique only
-- within their owner, so the same purchased game may be imported by many hosts.
DROP INDEX IF EXISTS games_title_idx;
DROP INDEX IF EXISTS games_public_title_idx;
DROP INDEX IF EXISTS games_personal_title_idx;

CREATE UNIQUE INDEX games_public_title_idx ON games(lower(title)) WHERE NOT personal_only;
CREATE UNIQUE INDEX games_personal_title_idx ON games(created_by,lower(title))
  WHERE personal_only AND created_by IS NOT NULL;

-- Existing ownerless personal rows remain private and inaccessible; all new or
-- modified personal rows must have an owner.
ALTER TABLE games ADD CONSTRAINT games_personal_owner_required
  CHECK (NOT personal_only OR created_by IS NOT NULL) NOT VALID;
