-- Additive: existing customers, intake grants and send gates are unchanged.
CREATE TABLE customer_invitations (
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 email_hash TEXT NOT NULL,
 email_cipher TEXT NOT NULL,
 created_by TEXT NOT NULL REFERENCES users(id),
 expires_at INTEGER NOT NULL,
 claimed_user_id TEXT REFERENCES users(id) ON DELETE CASCADE,
 created_at INTEGER NOT NULL,
 PRIMARY KEY(tenant_id,email_hash)
);
CREATE INDEX customer_invitation_email ON customer_invitations(email_hash,expires_at);
CREATE TABLE setup_approvals (
 tenant_id TEXT NOT NULL,
 property_id TEXT NOT NULL,
 user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
 config_revision INTEGER NOT NULL,
 approved_at INTEGER NOT NULL,
 PRIMARY KEY(tenant_id,property_id,user_id),
 FOREIGN KEY(tenant_id,property_id) REFERENCES properties(tenant_id,id) ON DELETE CASCADE
);
-- Purpose is separate from legacy kind, so outstanding Gmail/login states remain valid.
ALTER TABLE oauth_states ADD COLUMN purpose TEXT CHECK(purpose IS NULL OR purpose='sheets');
CREATE TABLE sheets_connections (
 tenant_id TEXT NOT NULL,
 user_id TEXT NOT NULL,
 token_cipher TEXT NOT NULL,
 updated_at INTEGER NOT NULL,
 PRIMARY KEY(tenant_id,user_id),
 FOREIGN KEY(tenant_id,user_id) REFERENCES memberships(tenant_id,user_id) ON DELETE CASCADE
);
CREATE TABLE property_imports (
 tenant_id TEXT NOT NULL,
 property_id TEXT NOT NULL,
 source_cipher TEXT,
 preview_cipher TEXT,
 preview_id TEXT,
 preview_user_id TEXT,
 preview_expires_at INTEGER,
 revision INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(tenant_id,property_id),
 FOREIGN KEY(tenant_id,property_id) REFERENCES properties(tenant_id,id) ON DELETE CASCADE
);
-- Approval must still reference the current, same-user preview at commit time.
CREATE TABLE property_import_commits (
 tenant_id TEXT NOT NULL,
 property_id TEXT NOT NULL,
 preview_id TEXT NOT NULL,
 user_id TEXT NOT NULL,
 PRIMARY KEY(tenant_id,property_id),
 FOREIGN KEY(tenant_id,property_id) REFERENCES properties(tenant_id,id) ON DELETE CASCADE
);
CREATE TRIGGER property_import_commit_guard BEFORE INSERT ON property_import_commits
WHEN NOT EXISTS (SELECT 1 FROM property_imports i WHERE i.tenant_id=NEW.tenant_id AND i.property_id=NEW.property_id AND i.preview_id=NEW.preview_id AND i.preview_user_id=NEW.user_id AND i.preview_expires_at>unixepoch()*1000)
BEGIN SELECT RAISE(ABORT,'import_preview_expired'); END;
