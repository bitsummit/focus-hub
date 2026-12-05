-- Match the credential email validator before invalidating existing sessions.
DO $migration$
BEGIN
    IF EXISTS (
        SELECT 1 FROM users
        WHERE char_length(email) > 254
           OR email !~ $email$^(?:[A-Za-z0-9_'+-]+[.])*[A-Za-z0-9_'+-]*[A-Za-z0-9_+-]@(?:[A-Za-z0-9][A-Za-z0-9-]*[.])+[A-Za-z]{2,}$$email$
    ) THEN
        RAISE EXCEPTION USING ERRCODE = 'FA004', MESSAGE = 'Existing email is incompatible with Better Auth';
    END IF;
END
$migration$;

ALTER TABLE users
    ADD COLUMN email_verified BOOLEAN NOT NULL DEFAULT FALSE,
    ADD COLUMN image TEXT,
    ADD COLUMN auth_updated_at TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP;

CREATE TABLE auth_accounts (
    id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,
    account_id TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    user_id TEXT COLLATE "C" NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    password TEXT,
    access_token TEXT,
    refresh_token TEXT,
    id_token TEXT,
    access_token_expires_at TIMESTAMPTZ,
    refresh_token_expires_at TIMESTAMPTZ,
    scope TEXT,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL,
    UNIQUE (provider_id, account_id)
);
CREATE INDEX auth_accounts_user ON auth_accounts(user_id);

UPDATE users SET email=focus_ascii_fold(email) WHERE email<>focus_ascii_fold(email);

INSERT INTO auth_accounts (id,account_id,provider_id,user_id,password,created_at,updated_at)
SELECT id,id,'credential',id,password_hash,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP FROM users;
ALTER TABLE users DROP COLUMN password_hash;

-- Existing cookies belong to the retired session format. Users sign in again.
DELETE FROM sessions;
ALTER TABLE sessions
    DROP COLUMN id_hash,
    DROP COLUMN csrf_token,
    ALTER COLUMN expires_at TYPE TIMESTAMPTZ USING expires_at::TIMESTAMPTZ,
    ALTER COLUMN created_at TYPE TIMESTAMPTZ USING created_at::TIMESTAMPTZ,
    ADD COLUMN id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,
    ADD COLUMN token TEXT NOT NULL UNIQUE,
    ADD COLUMN updated_at TIMESTAMPTZ NOT NULL,
    ADD COLUMN ip_address TEXT,
    ADD COLUMN user_agent TEXT;
CREATE INDEX sessions_auth_user ON sessions(user_id);
CREATE INDEX sessions_auth_expiration ON sessions(expires_at);

CREATE TABLE auth_verifications (
    id TEXT PRIMARY KEY DEFAULT gen_random_uuid()::TEXT,
    identifier TEXT NOT NULL,
    value TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    created_at TIMESTAMPTZ NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX auth_verifications_identifier ON auth_verifications(identifier);
