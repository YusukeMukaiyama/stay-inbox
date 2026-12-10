CREATE TABLE daily_audit_runs (
 id TEXT PRIMARY KEY,
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 run_day TEXT NOT NULL,
 window_start INTEGER NOT NULL,
 window_end INTEGER NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('running','complete','partial','no_data','failed')),
 lease_until INTEGER NOT NULL,
 attempts INTEGER NOT NULL DEFAULT 1,
 report_cipher TEXT,
 counts_json TEXT NOT NULL DEFAULT '{}',
 new_findings INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL,
 completed_at INTEGER,
 content_expires_at INTEGER NOT NULL,
 mail_state TEXT NOT NULL DEFAULT 'pending' CHECK(mail_state IN ('pending','sending','sent','not_needed','cancelled')),
 mail_attempts INTEGER NOT NULL DEFAULT 0,
 mail_next_at INTEGER NOT NULL DEFAULT 0,
 mail_message_id TEXT,
 UNIQUE(tenant_id,run_day)
);
CREATE INDEX daily_audit_runs_due ON daily_audit_runs(status,mail_state,mail_next_at);
CREATE TABLE daily_audit_findings (
 id TEXT PRIMARY KEY,
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 fingerprint TEXT NOT NULL,
 category TEXT NOT NULL,
 severity TEXT NOT NULL CHECK(severity IN ('high','medium','low')),
 status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','acknowledged','resolved','dismissed')),
 source_ref TEXT NOT NULL,
 details_cipher TEXT,
 revision INTEGER NOT NULL DEFAULT 1,
 first_seen_at INTEGER NOT NULL,
 last_seen_at INTEGER NOT NULL,
 last_run_id TEXT NOT NULL,
 content_expires_at INTEGER NOT NULL,
 retain_until INTEGER NOT NULL,
 UNIQUE(tenant_id,fingerprint)
);
CREATE INDEX daily_audit_findings_open ON daily_audit_findings(tenant_id,status,last_seen_at);
