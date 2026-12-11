-- Persistent workspaces owned by authenticated users.

CREATE TABLE workspaces (
    id UUID PRIMARY KEY
        DEFAULT pg_catalog.gen_random_uuid(),

    owner_id UUID NOT NULL
        REFERENCES "user"(id)
        ON DELETE CASCADE,

    name TEXT NOT NULL
        CHECK (char_length(btrim(name)) BETWEEN 1 AND 48),

    language TEXT NOT NULL
        CHECK (language IN ('python', 'cpp', 'java')),

    code TEXT NOT NULL DEFAULT ''
        CHECK (octet_length(code) <= 65536),

    stdin TEXT NOT NULL DEFAULT ''
        CHECK (octet_length(stdin) <= 16384),

    version INTEGER NOT NULL DEFAULT 1
        CHECK (version >= 1),

    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),

    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX workspaces_owner_updated_idx
    ON workspaces (owner_id, updated_at DESC);