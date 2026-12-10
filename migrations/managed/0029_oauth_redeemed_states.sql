-- Starting Google sign-in no longer writes to D1: the pending state, nonce and PKCE
-- verifier live in a sealed browser cookie. A state is remembered here only after
-- Google accepted its code, until it expires, so one callback cannot be replayed.
-- oauth_states is no longer written; existing rows expire and are deleted as before.
CREATE TABLE oauth_redeemed_states (
 state_hash TEXT PRIMARY KEY,
 expires_at INTEGER NOT NULL
);
CREATE INDEX oauth_redeemed_states_expiry ON oauth_redeemed_states(expires_at);
