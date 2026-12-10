-- Counts survive tenant deletion; only a nonreversible scope hash is retained.
CREATE TABLE live_review_budgets (
 scope_hash TEXT NOT NULL,
 metric TEXT NOT NULL CHECK(metric IN ('reads','jev','line')),
 value INTEGER NOT NULL CHECK(value>=0),
 PRIMARY KEY(scope_hash,metric)
);
CREATE UNIQUE INDEX inbox_line_scope ON inbox(tenant_id,connection_id,id);
CREATE TABLE line_outbox (
 id TEXT PRIMARY KEY,
 tenant_id TEXT NOT NULL,
 connection_id TEXT NOT NULL,
 inbox_id TEXT NOT NULL UNIQUE,
 scope_hash TEXT NOT NULL,
 route_hash TEXT NOT NULL,
 source_hash TEXT NOT NULL,
 payload_cipher TEXT,
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','failed','expired','cancelled')),
 attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0 AND attempts<=3),
 first_attempt_at INTEGER,
 next_attempt_at INTEGER NOT NULL DEFAULT 0,
 created_at INTEGER NOT NULL,
 expires_at INTEGER NOT NULL,
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connections(tenant_id,id) ON DELETE CASCADE,
 FOREIGN KEY(tenant_id,connection_id,inbox_id) REFERENCES inbox(tenant_id,connection_id,id) ON DELETE CASCADE
);
CREATE INDEX line_outbox_pending ON line_outbox(tenant_id,connection_id,state,next_attempt_at);
