-- Lock down direct client (PostgREST / Data API) access.
--
-- Every read and write goes through the edge functions, which connect with the
-- service role (bypasses RLS) and enforce the real rules: Ed25519 signature and
-- hash-chain verification for stream blobs, merkle proofs and ownership for
-- blob objects, JWT ownership for account config.
--
-- The policies and grants removed here let clients skip those checks:
--   * blobs: any authenticated user could INSERT rows for any pubkey without a
--     signature, and UPDATE their own rows onto another stream.
--   * blobs: anon could SELECT the whole table, enumerating every stream,
--     its owner_id, origin and ciphertext.
--   * blob_uploads: the owner could set tus_upload_url, which the edge function
--     then fetches with the service role key attached.
--   * blob_objects: a user could insert a row to claim a root hash with no data.
--
-- RLS stays enabled with no policies, so anon/authenticated are denied even if
-- a grant is reintroduced by mistake.

-- blobs
DROP POLICY IF EXISTS "Anyone can read blobs" ON blobs;
DROP POLICY IF EXISTS "Authenticated users can insert blobs" ON blobs;
DROP POLICY IF EXISTS "Authenticated users can update their own blobs" ON blobs;
ALTER TABLE blobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE blobs FROM PUBLIC, anon, authenticated;

-- account_config
DROP POLICY IF EXISTS "Users can read own config" ON account_config;
DROP POLICY IF EXISTS "Users can insert own config" ON account_config;
DROP POLICY IF EXISTS "Users can update own config" ON account_config;
DROP POLICY IF EXISTS "Users can delete own config" ON account_config;
ALTER TABLE account_config ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE account_config FROM PUBLIC, anon, authenticated;

-- blob_objects
DROP POLICY IF EXISTS blob_objects_select_own ON blob_objects;
DROP POLICY IF EXISTS blob_objects_insert_own ON blob_objects;
ALTER TABLE blob_objects ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE blob_objects FROM PUBLIC, anon, authenticated;

-- blob_uploads
DROP POLICY IF EXISTS blob_uploads_select_own ON blob_uploads;
DROP POLICY IF EXISTS blob_uploads_insert_own ON blob_uploads;
DROP POLICY IF EXISTS blob_uploads_update_own ON blob_uploads;
DROP POLICY IF EXISTS blob_uploads_delete_own ON blob_uploads;
ALTER TABLE blob_uploads ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE blob_uploads FROM PUBLIC, anon, authenticated;

-- The edge functions' role keeps full access.
GRANT ALL ON TABLE blobs, account_config, blob_objects, blob_uploads TO service_role;

-- Helper functions: nothing calls these over RPC. Remove the test-data
-- deleter outright and stop exposing the rest to clients.
DROP FUNCTION IF EXISTS clear_test_data();
REVOKE EXECUTE ON FUNCTION get_collection_info(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION get_latest_blob(TEXT) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION get_blob_by_index(TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE EXECUTE ON FUNCTION update_updated_at_column() FROM PUBLIC, anon, authenticated;
