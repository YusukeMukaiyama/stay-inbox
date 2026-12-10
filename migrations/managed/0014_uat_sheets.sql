-- Separate consent marker; existing Gmail/readonly Sheets OAuth states remain valid.
ALTER TABLE oauth_states ADD COLUMN uat_sheet INTEGER NOT NULL DEFAULT 0 CHECK(uat_sheet IN (0,1));
CREATE TABLE uat_sheet_exports (
 tenant_id TEXT PRIMARY KEY,
 user_id TEXT NOT NULL,
 token_cipher TEXT,
 spreadsheet_id TEXT,
 started_at INTEGER NOT NULL,
 ends_at INTEGER NOT NULL,
 enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
 last_synced_at INTEGER,
 last_error TEXT,
 FOREIGN KEY(tenant_id,user_id) REFERENCES memberships(tenant_id,user_id) ON DELETE CASCADE
);
CREATE TABLE uat_sheet_items (
 tenant_id TEXT NOT NULL REFERENCES uat_sheet_exports(tenant_id) ON DELETE CASCADE,
 inbox_id TEXT NOT NULL,
 digest TEXT NOT NULL,
 PRIMARY KEY(tenant_id,inbox_id)
);
