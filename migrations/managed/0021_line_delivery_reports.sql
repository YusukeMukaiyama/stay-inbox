CREATE TABLE line_delivery_reports (
 id TEXT PRIMARY KEY,
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 source_kind TEXT NOT NULL CHECK(source_kind IN ('inquiry','legacy','routed')),
 source_id TEXT NOT NULL,
 inbox_ids TEXT NOT NULL,
 connection_ids TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('waiting','attempted','accepted','failed','unknown','covered')),
 reason TEXT NOT NULL,
 provider_request_id TEXT,
 payload_cipher TEXT,
 revision INTEGER NOT NULL DEFAULT 1,
 mail_state TEXT NOT NULL DEFAULT 'pending' CHECK(mail_state IN ('pending','sending','sent','cancelled')),
 mail_attempts INTEGER NOT NULL DEFAULT 0,
 mail_message_id TEXT,
 next_attempt_at INTEGER NOT NULL,
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL,
 content_expires_at INTEGER NOT NULL,
 retain_until INTEGER NOT NULL,
 UNIQUE(tenant_id,source_kind,source_id)
);
CREATE INDEX line_delivery_reports_due ON line_delivery_reports(mail_state,next_attempt_at);
CREATE INDEX line_delivery_reports_tenant ON line_delivery_reports(tenant_id,created_at);
