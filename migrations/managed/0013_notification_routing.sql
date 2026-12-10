-- Additive only. Existing mailbox settings, ciphertext and budget identities stay valid.
CREATE TABLE notification_settings (
 tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL DEFAULT 0,
 enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
 created_at INTEGER NOT NULL
);
CREATE TABLE notification_revisions (
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 revision INTEGER NOT NULL,
 PRIMARY KEY(tenant_id,revision)
);
CREATE TABLE tenant_line_accounts (
 tenant_id TEXT PRIMARY KEY REFERENCES tenants(id) ON DELETE CASCADE,
 account_key TEXT NOT NULL UNIQUE,
 official_id TEXT NOT NULL,
 credentials_cipher TEXT NOT NULL,
 updated_at INTEGER NOT NULL
);
CREATE TABLE notification_recipients (
 id TEXT PRIMARY KEY,
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 profile_cipher TEXT NOT NULL,
 email_hash TEXT,
 email_enabled INTEGER NOT NULL CHECK(email_enabled IN (0,1)),
 line_enabled INTEGER NOT NULL CHECK(line_enabled IN (0,1)),
 operator INTEGER NOT NULL DEFAULT 0 CHECK(operator IN (0,1)),
 line_cipher TEXT,
 line_hash TEXT,
 pair_code_hash TEXT UNIQUE,
 pair_expires_at INTEGER,
 candidate_cipher TEXT,
 deleted_at INTEGER,
 UNIQUE(tenant_id,id),
 UNIQUE(tenant_id,line_hash),
 UNIQUE(tenant_id,email_hash)
);
CREATE INDEX notification_recipient_tenant ON notification_recipients(tenant_id,deleted_at);
CREATE TABLE notification_events (
 id TEXT PRIMARY KEY REFERENCES inbox(id) ON DELETE CASCADE,
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 source_hash TEXT NOT NULL,
 payload_cipher TEXT,
 not_before INTEGER NOT NULL,
 urgent INTEGER NOT NULL CHECK(urgent IN (0,1)),
 created_at INTEGER NOT NULL,
 expires_at INTEGER NOT NULL
);
CREATE TABLE notification_batches (
 id TEXT PRIMARY KEY,
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 recipient_id TEXT NOT NULL,
 channel TEXT NOT NULL CHECK(channel IN ('line','email')),
 account_key TEXT,
 route_hash TEXT NOT NULL,
 reason TEXT NOT NULL DEFAULT 'inquiry',
 dedupe TEXT UNIQUE,
 payload_cipher TEXT,
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','failed','cancelled')),
 attempts INTEGER NOT NULL DEFAULT 0,
 reserved_month TEXT,
 first_attempt_at INTEGER,
 next_attempt_at INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL,
 expires_at INTEGER NOT NULL,
 FOREIGN KEY(tenant_id,recipient_id) REFERENCES notification_recipients(tenant_id,id) ON DELETE CASCADE
);
CREATE TABLE notification_deliveries (
 event_id TEXT NOT NULL REFERENCES notification_events(id) ON DELETE CASCADE,
 recipient_id TEXT NOT NULL REFERENCES notification_recipients(id) ON DELETE CASCADE,
 kind TEXT NOT NULL DEFAULT 'inquiry' CHECK(kind IN ('inquiry','reminder')),
 batch_id TEXT REFERENCES notification_batches(id),
 PRIMARY KEY(event_id,recipient_id,kind)
);
CREATE INDEX notification_batch_pending ON notification_batches(tenant_id,state,next_attempt_at);
CREATE INDEX notification_event_due ON notification_events(tenant_id,not_before);
CREATE TABLE notification_months (
 account_key TEXT NOT NULL,
 month TEXT NOT NULL,
 used INTEGER NOT NULL DEFAULT 0,
 stopped INTEGER NOT NULL DEFAULT 0 CHECK(stopped IN (0,1)),
 notified INTEGER NOT NULL DEFAULT 0 CHECK(notified IN (0,1)),
 PRIMARY KEY(account_key,month)
);
CREATE TABLE inquiry_identities (
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 identity_hash TEXT NOT NULL,
 claim_id TEXT NOT NULL,
 inbox_id TEXT REFERENCES inbox(id) ON DELETE CASCADE,
 expires_at INTEGER NOT NULL,
 PRIMARY KEY(tenant_id,identity_hash)
);
CREATE TABLE inquiry_sources (
 tenant_id TEXT NOT NULL,
 connection_id TEXT NOT NULL,
 message_id TEXT NOT NULL,
 thread_id TEXT NOT NULL,
 origin_hash TEXT,
 inbox_id TEXT NOT NULL REFERENCES inbox(id) ON DELETE CASCADE,
 created_at INTEGER NOT NULL,
 PRIMARY KEY(tenant_id,connection_id,message_id),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connections(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX inquiry_source_inbox ON inquiry_sources(tenant_id,inbox_id);
CREATE TABLE gmail_intake_permissions (
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 email_hash TEXT NOT NULL,
 granted_by TEXT NOT NULL REFERENCES users(id),
 created_at INTEGER NOT NULL,
 PRIMARY KEY(tenant_id,email_hash)
);
