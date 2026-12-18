-- Collaborative data foundation. Existing workspaces retain personal semantics.
ALTER TABLE workspaces
    ADD COLUMN mode TEXT NOT NULL DEFAULT 'personal'
        CHECK (mode IN ('personal', 'collaborative')),
    ADD COLUMN participant_connection_limit INTEGER NOT NULL DEFAULT 5
        CHECK (participant_connection_limit BETWEEN 1 AND 100),
    ADD COLUMN authorization_version BIGINT NOT NULL DEFAULT 1
        CHECK (authorization_version >= 1);

-- The owner is represented ONLY by workspaces.owner_id, never by a member row.
CREATE TABLE workspace_members (
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    role TEXT NOT NULL CHECK (role IN ('editor', 'viewer')),
    joined_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (workspace_id, user_id)
);
CREATE INDEX workspace_members_user_idx ON workspace_members (user_id, workspace_id);

CREATE TABLE workspace_invitations (
    id UUID PRIMARY KEY DEFAULT pg_catalog.gen_random_uuid(),
    workspace_id UUID NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
    token_hash BYTEA NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    role TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('editor', 'viewer')),
    created_by UUID NOT NULL REFERENCES "user"(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT statement_timestamp(),
    expires_at TIMESTAMPTZ NOT NULL DEFAULT (statement_timestamp() + INTERVAL '24 hours'),
    revoked_at TIMESTAMPTZ,
    max_uses INTEGER NOT NULL DEFAULT 1 CHECK (max_uses BETWEEN 1 AND 100),
    use_count INTEGER NOT NULL DEFAULT 0 CHECK (use_count >= 0 AND use_count <= max_uses),
    CHECK (expires_at > created_at),
    CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);
CREATE INDEX workspace_invitations_active_idx
    ON workspace_invitations (workspace_id, expires_at) WHERE revoked_at IS NULL;

-- Opaque Yjs update-V1 snapshot: validation/commit acknowledgements arrive later.
-- code/stdin remain existing text projections; do not duplicate them here.
CREATE TABLE workspace_documents (
    workspace_id UUID PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
    epoch UUID NOT NULL DEFAULT pg_catalog.gen_random_uuid(),
    format_version SMALLINT NOT NULL DEFAULT 1 CHECK (format_version = 1),
    state BYTEA NOT NULL CHECK (octet_length(state) BETWEEN 1 AND 2097152),
    state_hash BYTEA GENERATED ALWAYS AS (sha256(state)) STORED,
    committed_seq BIGINT NOT NULL DEFAULT 0 CHECK (committed_seq >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp()
);

CREATE FUNCTION guard_workspace_lifecycle() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    IF NEW.id IS DISTINCT FROM OLD.id OR NEW.owner_id IS DISTINCT FROM OLD.owner_id THEN
        RAISE EXCEPTION 'Workspace identity and ownership are immutable' USING ERRCODE = '23514';
    END IF;
    IF OLD.mode = 'collaborative' AND NEW.mode <> OLD.mode THEN
        RAISE EXCEPTION 'Collaborative conversion is one-way' USING ERRCODE = '23514';
    END IF;
    IF OLD.mode = 'personal' AND NEW.mode = 'collaborative' AND NEW.version <= OLD.version THEN
        RAISE EXCEPTION 'Conversion must advance the workspace version' USING ERRCODE = '23514';
    END IF;
    IF NEW.authorization_version < OLD.authorization_version THEN
        RAISE EXCEPTION 'Authorization version cannot decrease' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER workspace_lifecycle_guard BEFORE UPDATE ON workspaces
    FOR EACH ROW EXECUTE FUNCTION guard_workspace_lifecycle();

-- Fail closed even for the old server's full-document UPDATE statement. A future
-- migration must introduce a dedicated atomic snapshot/projection writer before
-- shared content writes are enabled; there is deliberately no bypass flag.
CREATE FUNCTION reject_collaborative_http_content() RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Collaborative content requires a document persistence writer' USING ERRCODE = '23514';
END;
$$;
CREATE TRIGGER workspace_collaborative_content_guard BEFORE UPDATE OF code, stdin ON workspaces
    FOR EACH ROW WHEN (OLD.mode = 'collaborative' OR NEW.mode = 'collaborative')
    EXECUTE FUNCTION reject_collaborative_http_content();

-- Serialize membership changes with permission-checked workspace transactions.
CREATE FUNCTION guard_workspace_member() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE target UUID; parent workspaces%ROWTYPE;
BEGIN
    IF TG_OP = 'UPDATE' AND (NEW.workspace_id <> OLD.workspace_id OR NEW.user_id <> OLD.user_id) THEN
        RAISE EXCEPTION 'Membership identity is immutable' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'DELETE' THEN target := OLD.workspace_id; ELSE target := NEW.workspace_id; END IF;
    SELECT * INTO parent FROM workspaces WHERE id = target FOR UPDATE;
    IF NOT FOUND AND TG_OP = 'DELETE' THEN RETURN OLD; END IF; -- parent cascade
    IF NOT FOUND THEN RAISE EXCEPTION 'Workspace does not exist' USING ERRCODE = '23503'; END IF;
    IF TG_OP <> 'DELETE' THEN
        IF parent.mode <> 'collaborative' OR parent.owner_id = NEW.user_id THEN
            RAISE EXCEPTION 'Members must be non-owner collaborators' USING ERRCODE = '23514';
        END IF;
        NEW.updated_at := clock_timestamp();
    END IF;
    UPDATE workspaces SET authorization_version = authorization_version + 1 WHERE id = target;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER workspace_member_guard BEFORE INSERT OR UPDATE OR DELETE ON workspace_members
    FOR EACH ROW EXECUTE FUNCTION guard_workspace_member();

CREATE FUNCTION guard_workspace_invitation() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE parent workspaces%ROWTYPE;
BEGIN
    IF TG_OP = 'UPDATE' AND (NEW.id <> OLD.id OR NEW.workspace_id <> OLD.workspace_id
        OR NEW.created_by <> OLD.created_by OR NEW.token_hash <> OLD.token_hash
        OR NEW.created_at <> OLD.created_at OR NEW.role <> OLD.role
        OR NEW.expires_at <> OLD.expires_at OR NEW.max_uses <> OLD.max_uses) THEN
        RAISE EXCEPTION 'Invitation grant is immutable; create a new invitation' USING ERRCODE = '23514';
    END IF;
    SELECT * INTO parent FROM workspaces WHERE id = NEW.workspace_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Workspace does not exist' USING ERRCODE = '23503'; END IF;
    IF parent.mode <> 'collaborative' OR NEW.created_by <> parent.owner_id THEN
        RAISE EXCEPTION 'Only collaborative owners can create invitations' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'UPDATE' THEN
        IF NEW.use_count < OLD.use_count OR (OLD.revoked_at IS NOT NULL AND NEW.revoked_at IS DISTINCT FROM OLD.revoked_at) THEN
            RAISE EXCEPTION 'Invitation consumption and revocation are irreversible' USING ERRCODE = '23514';
        END IF;
        IF NEW.use_count > OLD.use_count AND (NEW.revoked_at IS NOT NULL OR NEW.expires_at <= clock_timestamp()) THEN
            RAISE EXCEPTION 'Invitation is expired or revoked' USING ERRCODE = '23514';
        END IF;
    ELSIF NEW.use_count <> 0 THEN
        RAISE EXCEPTION 'New invitations must be unused' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER workspace_invitation_guard BEFORE INSERT OR UPDATE ON workspace_invitations
    FOR EACH ROW EXECUTE FUNCTION guard_workspace_invitation();

CREATE FUNCTION guard_workspace_document() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE parent_mode TEXT;
BEGIN
    IF TG_OP = 'UPDATE' AND (NEW.workspace_id <> OLD.workspace_id OR NEW.epoch <> OLD.epoch
        OR NEW.format_version <> OLD.format_version) THEN
        RAISE EXCEPTION 'Document identity and format are immutable' USING ERRCODE = '23514';
    END IF;
    SELECT mode INTO parent_mode FROM workspaces WHERE id = NEW.workspace_id FOR UPDATE;
    IF NOT FOUND THEN RAISE EXCEPTION 'Workspace does not exist' USING ERRCODE = '23503'; END IF;
    IF parent_mode <> 'collaborative' THEN
        RAISE EXCEPTION 'Personal workspaces cannot have collaborative documents' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'UPDATE' AND (NEW.committed_seq < OLD.committed_seq
        OR (NEW.state <> OLD.state AND NEW.committed_seq <= OLD.committed_seq)) THEN
        RAISE EXCEPTION 'Document changes must advance the committed sequence' USING ERRCODE = '23514';
    END IF;
    NEW.updated_at := clock_timestamp();
    RETURN NEW;
END;
$$;
CREATE TRIGGER workspace_document_guard BEFORE INSERT OR UPDATE ON workspace_documents
    FOR EACH ROW EXECUTE FUNCTION guard_workspace_document();

-- Deferred so conversion and initial snapshot insertion can occur in one
-- transaction, while incomplete conversions/document deletions cannot commit.
CREATE FUNCTION check_workspace_document_pair() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE target UUID; parent_mode TEXT; has_document BOOLEAN;
BEGIN
    IF TG_TABLE_NAME = 'workspaces' THEN target := NEW.id;
    ELSIF TG_OP = 'DELETE' THEN target := OLD.workspace_id;
    ELSE target := NEW.workspace_id;
    END IF;
    SELECT mode INTO parent_mode FROM workspaces WHERE id = target FOR UPDATE;
    IF NOT FOUND THEN RETURN NULL; END IF; -- workspace deletion cascade
    SELECT EXISTS (SELECT 1 FROM workspace_documents WHERE workspace_id = target) INTO has_document;
    IF (parent_mode = 'collaborative') <> has_document THEN
        RAISE EXCEPTION 'Collaborative workspaces require exactly one document' USING ERRCODE = '23514';
    END IF;
    RETURN NULL;
END;
$$;
CREATE CONSTRAINT TRIGGER workspace_document_pair_workspace AFTER INSERT OR UPDATE ON workspaces
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_workspace_document_pair();
CREATE CONSTRAINT TRIGGER workspace_document_pair_document AFTER INSERT OR UPDATE OR DELETE ON workspace_documents
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_workspace_document_pair();
