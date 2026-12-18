-- During a multi-user DELETE, a membership cascade can precede the owned
-- workspace cascade. Do not UPDATE a workspace whose owner is already gone:
-- that UPDATE would recheck its foreign key before the workspace is deleted.
CREATE OR REPLACE FUNCTION guard_workspace_member() RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE target UUID; parent workspaces%ROWTYPE;
BEGIN
    IF TG_OP = 'UPDATE' AND (NEW.workspace_id <> OLD.workspace_id OR NEW.user_id <> OLD.user_id) THEN
        RAISE EXCEPTION 'Membership identity is immutable' USING ERRCODE = '23514';
    END IF;
    IF TG_OP = 'DELETE' THEN target := OLD.workspace_id; ELSE target := NEW.workspace_id; END IF;
    SELECT * INTO parent FROM workspaces WHERE id = target FOR UPDATE;
    IF NOT FOUND AND TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    IF NOT FOUND THEN RAISE EXCEPTION 'Workspace does not exist' USING ERRCODE = '23503'; END IF;
    IF TG_OP = 'DELETE' AND NOT EXISTS (SELECT 1 FROM "user" WHERE id = parent.owner_id) THEN
        RETURN OLD;
    END IF;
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
