BEGIN;

CREATE TABLE IF NOT EXISTS profile_photos (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  object_key TEXT NOT NULL UNIQUE,
  public_url TEXT NOT NULL,
  content_type VARCHAR(30) NOT NULL CHECK (content_type IN ('image/jpeg','image/png','image/webp')),
  byte_size BIGINT NOT NULL CHECK (byte_size > 0 AND byte_size <= 12582912),
  position SMALLINT NOT NULL DEFAULT 0,
  is_primary BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_profile_photos_user_position
ON profile_photos(user_id, position, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS idx_profile_photos_one_primary
ON profile_photos(user_id) WHERE is_primary = TRUE;

INSERT INTO profile_photos
(user_id, object_key, public_url, content_type, byte_size, position, is_primary)
SELECT p.user_id,
       'legacy:' || p.user_id::text,
       p.avatar_url,
       'image/jpeg',
       1,
       0,
       TRUE
FROM profiles p
WHERE p.avatar_url IS NOT NULL
  AND p.avatar_url <> ''
  AND NOT EXISTS (
    SELECT 1 FROM profile_photos ph
    WHERE ph.user_id = p.user_id
  );

COMMIT;

ALTER TABLE profile_photos
  ADD COLUMN IF NOT EXISTS original_object_key TEXT;
