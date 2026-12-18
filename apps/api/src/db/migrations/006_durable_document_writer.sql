-- Narrow internal writer; application authorization and Yjs validation must run
-- first on this same transaction/client. The database role is trusted backend
-- infrastructure, not an end-user identity or a public mutation API.
CREATE OR REPLACE FUNCTION reject_collaborative_http_content() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF current_setting('codetogether.document_write', true) IS DISTINCT FROM NEW.id::text THEN
        RAISE EXCEPTION 'Collaborative content requires a document persistence writer' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;

CREATE FUNCTION persist_workspace_document(target UUID, expected_epoch UUID, expected_seq BIGINT,
    next_state BYTEA, next_code TEXT, next_stdin TEXT) RETURNS BIGINT LANGUAGE plpgsql AS $$
DECLARE next_seq BIGINT; previous_guard TEXT;
BEGIN
    PERFORM 1 FROM workspaces WHERE id = target AND mode = 'collaborative' FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Collaborative workspace unavailable' USING ERRCODE = '23514'; END IF;
    UPDATE workspace_documents SET state = next_state, committed_seq = committed_seq + 1
        WHERE workspace_id = target AND epoch = expected_epoch AND committed_seq = expected_seq
        RETURNING committed_seq INTO next_seq;
    IF NOT FOUND THEN RAISE EXCEPTION 'Document state conflict' USING ERRCODE = '40001'; END IF;
    previous_guard := current_setting('codetogether.document_write', true);
    PERFORM set_config('codetogether.document_write', target::text, true);
    UPDATE workspaces SET code = next_code, stdin = next_stdin, updated_at = clock_timestamp() WHERE id = target;
    PERFORM set_config('codetogether.document_write', COALESCE(previous_guard, ''), true);
    RETURN next_seq;
END;
$$;
REVOKE ALL ON FUNCTION persist_workspace_document(UUID, UUID, BIGINT, BYTEA, TEXT, TEXT) FROM PUBLIC;
