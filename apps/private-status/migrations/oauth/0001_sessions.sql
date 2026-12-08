-- Sign-in sessions: refresh tokens and their keys. This database holds nothing else.
-- The statement is `d1SessionSchema()` from @svelte-atproto/oauth 0.6.
CREATE TABLE IF NOT EXISTS oauth_sessions (
	did TEXT PRIMARY KEY,
	session_json TEXT,
	lease_id TEXT,
	lease_expires_at INTEGER,
	committed_leases TEXT NOT NULL DEFAULT '[]',
	issued_at INTEGER,
	refreshed_at INTEGER,
	access_token_expires_at INTEGER,
	confidential INTEGER,
	issuer TEXT,
	written_at INTEGER
) WITHOUT ROWID;
