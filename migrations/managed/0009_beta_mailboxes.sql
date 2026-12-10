-- Per-connection opt-in. No existing mailbox is enabled by this migration.
CREATE TABLE mailbox_settings (
 tenant_id TEXT NOT NULL,
 connection_id TEXT NOT NULL,
 revision INTEGER NOT NULL DEFAULT 0,
 enabled INTEGER NOT NULL DEFAULT 0 CHECK(enabled IN (0,1)),
 run_id TEXT,
 started_at INTEGER,
 ends_at INTEGER,
 max_reads INTEGER,
 max_jev INTEGER,
 max_line INTEGER,
 line_cipher TEXT,
 line_hash TEXT,
 paired_at INTEGER,
 pair_code_hash TEXT UNIQUE,
 pair_expires_at INTEGER,
 candidate_cipher TEXT,
 PRIMARY KEY(tenant_id,connection_id),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connections(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX mailbox_settings_active ON mailbox_settings(enabled,ends_at,connection_id);
