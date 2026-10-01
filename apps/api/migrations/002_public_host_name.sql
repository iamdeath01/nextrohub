ALTER TABLE machines ADD COLUMN IF NOT EXISTS public_host_name text;
UPDATE machines SET public_host_name=concat('Host #',upper(substring(id::text from 1 for 6)))
  WHERE public_host_name IS NULL;
ALTER TABLE machines ALTER COLUMN public_host_name SET NOT NULL;
