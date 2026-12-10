-- Vault files in object storage instead of the database. Additive and safe to
-- re-run: nothing is dropped, and old rows keep their base64 in file_data.
--
-- storage_key: the object's key in the bucket (STORAGE_BUCKET), shaped
--   documents/<user id>/<document id>. NULL for files kept in file_data.
-- file_size: the file's size in bytes, for new uploads.
ALTER TABLE documents ADD COLUMN IF NOT EXISTS storage_key text;
ALTER TABLE documents ADD COLUMN IF NOT EXISTS file_size bigint;
-- One row per stored object, so deleting one document can never remove another's file.
CREATE UNIQUE INDEX IF NOT EXISTS documents_storage_key_idx ON documents (storage_key) WHERE storage_key IS NOT NULL;
