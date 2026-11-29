ALTER TABLE workspaces ADD COLUMN is_personal BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE workspaces DROP CONSTRAINT workspaces_owner_user_id_key;
CREATE UNIQUE INDEX workspaces_personal_owner ON workspaces(owner_user_id) WHERE is_personal;
CREATE INDEX workspace_members_user ON workspace_members(user_id);

CREATE TABLE invitations (
    id TEXT COLLATE "C" PRIMARY KEY,
    workspace_id TEXT COLLATE "C" NOT NULL REFERENCES workspaces(id),
    email TEXT COLLATE "C" NOT NULL,
    token_hash TEXT COLLATE "C" NOT NULL UNIQUE,
    expires_at TIMESTAMPTZ NOT NULL,
    UNIQUE (workspace_id,email)
);
