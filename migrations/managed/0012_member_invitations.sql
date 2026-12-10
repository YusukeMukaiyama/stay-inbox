-- Additive: invites one verified Google account into an existing organization as a
-- reviewer or viewer. Owners are still created only by the operator's customer setup.
CREATE TABLE member_invitations (
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 email_hash TEXT NOT NULL,
 email_cipher TEXT NOT NULL,
 role TEXT NOT NULL CHECK(role IN ('reviewer','viewer')),
 created_by TEXT NOT NULL REFERENCES users(id),
 expires_at INTEGER NOT NULL,
 claimed_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
 created_at INTEGER NOT NULL,
 PRIMARY KEY(tenant_id,email_hash)
);
CREATE INDEX member_invitation_email ON member_invitations(email_hash,expires_at);
