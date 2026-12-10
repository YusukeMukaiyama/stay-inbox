-- How quickly people respond to each inquiry and how much they change the prepared
-- reply. Timestamps and a per-mille edit ratio only: no body, draft, guest identity
-- or provider data. Rows are deleted together with the inquiry they measure.
CREATE TABLE inbox_metrics (
 tenant_id TEXT NOT NULL,
 connection_id TEXT NOT NULL,
 inbox_id TEXT NOT NULL,
 notified_at INTEGER,
 first_opened_at INTEGER,
 draft_saved_at INTEGER,
 handled_at INTEGER,
 draft_edit_permille INTEGER CHECK(draft_edit_permille BETWEEN 0 AND 1000),
 PRIMARY KEY(tenant_id,inbox_id),
 FOREIGN KEY(tenant_id,connection_id,inbox_id) REFERENCES inbox(tenant_id,connection_id,id) ON DELETE CASCADE
);
