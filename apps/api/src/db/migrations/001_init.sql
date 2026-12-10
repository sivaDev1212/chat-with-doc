CREATE EXTENSION IF NOT EXISTS pgcrypto;
CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS users (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL,
  email text NOT NULL UNIQUE,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT users_owner_matches_id CHECK (owner_id = id)
);

CREATE TABLE IF NOT EXISTS sessions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash bytea NOT NULL UNIQUE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS sessions_owner_idx ON sessions (owner_id);
CREATE INDEX IF NOT EXISTS sessions_expires_idx ON sessions (expires_at);

CREATE TABLE IF NOT EXISTS documents (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  filename text NOT NULL,
  normalized_name text NOT NULL,
  mime_type text NOT NULL,
  active_version_id uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS documents_owner_idx ON documents (owner_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS document_versions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_number int NOT NULL,
  status text NOT NULL CHECK (status IN ('queued', 'processing', 'ready', 'failed', 'superseded')),
  is_active boolean NOT NULL DEFAULT false,
  page_count int NULL,
  size_bytes int NOT NULL,
  sha256 text NOT NULL,
  error_message text NULL,
  has_unverified_pages boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(),
  superseded_at timestamptz NULL,
  UNIQUE (document_id, version_number)
);

CREATE INDEX IF NOT EXISTS document_versions_owner_doc_idx
  ON document_versions (owner_id, document_id, version_number DESC);
CREATE INDEX IF NOT EXISTS document_versions_active_idx
  ON document_versions (owner_id, is_active, status)
  WHERE is_active = true;

CREATE TABLE IF NOT EXISTS document_blobs (
  version_id uuid PRIMARY KEY REFERENCES document_versions(id) ON DELETE CASCADE,
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  content bytea NOT NULL
);

CREATE TABLE IF NOT EXISTS document_pages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  page_number int NOT NULL,
  markdown_text text NOT NULL,
  text_layer_text text NOT NULL,
  verification_status text NOT NULL CHECK (verification_status IN ('verified', 'number_mismatch', 'scanned_unverified')),
  mismatch_details jsonb NULL,
  UNIQUE (version_id, page_number)
);

CREATE INDEX IF NOT EXISTS document_pages_owner_version_idx
  ON document_pages (owner_id, version_id, page_number);

CREATE TABLE IF NOT EXISTS chunks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  page_number int NOT NULL,
  chunk_index int NOT NULL,
  chunk_type text NOT NULL CHECK (chunk_type IN ('prose', 'table')),
  heading_path text[] NOT NULL DEFAULT '{}',
  content text NOT NULL,
  page_verified boolean NOT NULL,
  embedding vector(__EMBEDDING_DIMENSIONS__) NOT NULL,
  tsv tsvector GENERATED ALWAYS AS (to_tsvector('english', content)) STORED,
  UNIQUE (version_id, chunk_index)
);

CREATE INDEX IF NOT EXISTS chunks_owner_version_idx ON chunks (owner_id, version_id);
CREATE INDEX IF NOT EXISTS chunks_tsv_gin_idx ON chunks USING GIN (tsv);

CREATE TABLE IF NOT EXISTS ingestion_jobs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  document_id uuid NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version_id uuid NOT NULL REFERENCES document_versions(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('queued', 'processing', 'completed', 'failed', 'cancelled')),
  attempts int NOT NULL DEFAULT 0,
  max_attempts int NOT NULL DEFAULT 3,
  lease_expires_at timestamptz NULL,
  last_error text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS ingestion_jobs_queue_idx
  ON ingestion_jobs (status, created_at)
  WHERE status = 'queued';

CREATE TABLE IF NOT EXISTS conversations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  title text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS conversations_owner_idx ON conversations (owner_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  conversation_id uuid NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('user', 'assistant')),
  content text NOT NULL,
  claims jsonb NULL,
  closest_passages jsonb NULL,
  refused boolean NOT NULL DEFAULT false,
  is_outdated boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS messages_owner_conv_idx ON messages (owner_id, conversation_id, created_at);

CREATE TABLE IF NOT EXISTS message_citations (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  owner_id uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  message_id uuid NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  document_id uuid NOT NULL,
  version_id uuid NOT NULL,
  chunk_id uuid NOT NULL,
  page_number int NOT NULL,
  quote text NOT NULL,
  page_verified boolean NOT NULL
);

CREATE INDEX IF NOT EXISTS message_citations_doc_idx ON message_citations (owner_id, document_id);
CREATE INDEX IF NOT EXISTS message_citations_msg_idx ON message_citations (owner_id, message_id);

-- Enforce Row-Level Security on every user-owned table (even table owners via FORCE)
DO $$
DECLARE
  tbl text;
BEGIN
  FOREACH tbl IN ARRAY ARRAY[
    'users',
    'sessions',
    'documents',
    'document_versions',
    'document_blobs',
    'document_pages',
    'chunks',
    'ingestion_jobs',
    'conversations',
    'messages',
    'message_citations'
  ]
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', tbl);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', tbl);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', tbl);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (owner_id = NULLIF(current_setting(''app.current_user_id'', true), '''')::uuid) WITH CHECK (owner_id = NULLIF(current_setting(''app.current_user_id'', true), '''')::uuid)',
      tbl
    );
  END LOOP;
END $$;

-- Narrow SECURITY DEFINER helpers for pre-auth lookups and worker job dequeuing
CREATE OR REPLACE FUNCTION auth_register_user(p_email text, p_password_hash text)
RETURNS TABLE(user_id uuid, email text, created_at timestamptz)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_id uuid := gen_random_uuid();
BEGIN
  RETURN QUERY
  INSERT INTO users (id, owner_id, email, password_hash)
  VALUES (v_id, v_id, lower(trim(p_email)), p_password_hash)
  RETURNING users.id, users.email, users.created_at;
END;
$$;

CREATE OR REPLACE FUNCTION auth_get_user_by_email(p_email text)
RETURNS TABLE(user_id uuid, email text, password_hash text, created_at timestamptz)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT u.id, u.email, u.password_hash, u.created_at
  FROM users u
  WHERE u.email = lower(trim(p_email))
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION auth_create_session(p_user_id uuid, p_token_hash bytea, p_expires_at timestamptz)
RETURNS uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_session_id uuid;
BEGIN
  INSERT INTO sessions (owner_id, token_hash, expires_at)
  VALUES (p_user_id, p_token_hash, p_expires_at)
  RETURNING id INTO v_session_id;
  RETURN v_session_id;
END;
$$;

CREATE OR REPLACE FUNCTION auth_lookup_session(p_token_hash bytea)
RETURNS TABLE(session_id uuid, user_id uuid, email text, user_created_at timestamptz, expires_at timestamptz)
LANGUAGE sql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
  SELECT s.id, u.id, u.email, u.created_at, s.expires_at
  FROM sessions s
  JOIN users u ON u.id = s.owner_id
  WHERE s.token_hash = p_token_hash
    AND s.expires_at > now()
  LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION claim_next_ingestion_job(p_lease_seconds int DEFAULT 120)
RETURNS TABLE(job_id uuid, owner_id uuid, document_id uuid, version_id uuid, attempts int, max_attempts int)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
BEGIN
  RETURN QUERY
  WITH next_job AS (
    SELECT j.id
    FROM ingestion_jobs j
    WHERE j.status = 'queued'
    ORDER BY j.created_at ASC
    LIMIT 1
    FOR UPDATE SKIP LOCKED
  )
  UPDATE ingestion_jobs j
  SET
    status = 'processing',
    attempts = j.attempts + 1,
    lease_expires_at = now() + make_interval(secs => p_lease_seconds),
    updated_at = now()
  FROM next_job
  WHERE j.id = next_job.id
  RETURNING j.id, j.owner_id, j.document_id, j.version_id, j.attempts, j.max_attempts;
END;
$$;

CREATE OR REPLACE FUNCTION reclaim_stale_ingestion_jobs()
RETURNS int
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, pg_temp
AS $$
DECLARE
  v_count int := 0;
  v_failed int := 0;
BEGIN
  WITH expired_fail AS (
    UPDATE ingestion_jobs j
    SET
      status = 'failed',
      last_error = COALESCE(j.last_error, 'Worker lease expired after max attempts'),
      updated_at = now()
    WHERE j.status = 'processing'
      AND j.lease_expires_at < now()
      AND j.attempts >= j.max_attempts
    RETURNING j.version_id
  )
  UPDATE document_versions v
  SET
    status = 'failed',
    is_active = false,
    error_message = COALESCE(v.error_message, 'Processing timed out after retries')
  FROM expired_fail ef
  WHERE v.id = ef.version_id
    AND v.status IN ('queued', 'processing');

  GET DIAGNOSTICS v_failed = ROW_COUNT;

  UPDATE ingestion_jobs
  SET
    status = 'queued',
    lease_expires_at = NULL,
    updated_at = now()
  WHERE status = 'processing'
    AND lease_expires_at < now()
    AND attempts < max_attempts;

  GET DIAGNOSTICS v_count = ROW_COUNT;
  RETURN v_count + v_failed;
END;
$$;

GRANT USAGE ON SCHEMA public TO app_user;
GRANT SELECT, INSERT, UPDATE, DELETE ON
  users,
  sessions,
  documents,
  document_versions,
  document_blobs,
  document_pages,
  chunks,
  ingestion_jobs,
  conversations,
  messages,
  message_citations
TO app_user;

REVOKE ALL ON FUNCTION auth_register_user(text, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_get_user_by_email(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_create_session(uuid, bytea, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION auth_lookup_session(bytea) FROM PUBLIC;
REVOKE ALL ON FUNCTION claim_next_ingestion_job(int) FROM PUBLIC;
REVOKE ALL ON FUNCTION reclaim_stale_ingestion_jobs() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION auth_register_user(text, text) TO app_user;
GRANT EXECUTE ON FUNCTION auth_get_user_by_email(text) TO app_user;
GRANT EXECUTE ON FUNCTION auth_create_session(uuid, bytea, timestamptz) TO app_user;
GRANT EXECUTE ON FUNCTION auth_lookup_session(bytea) TO app_user;
GRANT EXECUTE ON FUNCTION claim_next_ingestion_job(int) TO app_user;
GRANT EXECUTE ON FUNCTION reclaim_stale_ingestion_jobs() TO app_user;
