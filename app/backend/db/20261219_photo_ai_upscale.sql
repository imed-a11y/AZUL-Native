ALTER TABLE profile_photos
  ADD COLUMN IF NOT EXISTS original_object_key TEXT;

COMMENT ON COLUMN profile_photos.original_object_key IS
  'Private immutable uploaded source when a separate AI-upscaled display derivative is used.';
