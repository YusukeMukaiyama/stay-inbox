-- Owner follow-ups on LINE: reminders about unanswered inquiries and Gmail
-- connection alerts. Delivered by the same state machine as line_outbox and
-- counted in the same live LINE budget; the payload is encrypted and erased once
-- final. dedupe makes planning idempotent; resolved_at closes an alert incident.
CREATE TABLE line_followups (
 id TEXT PRIMARY KEY,
 tenant_id TEXT NOT NULL,
 connection_id TEXT NOT NULL,
 inbox_id TEXT,
 kind TEXT NOT NULL CHECK(kind IN ('reminder','gmail_reconnect','sync_stalled')),
 sequence INTEGER NOT NULL CHECK(sequence BETWEEN 1 AND 3),
 dedupe TEXT NOT NULL,
 scope_hash TEXT NOT NULL,
 route_hash TEXT NOT NULL,
 payload_cipher TEXT,
 state TEXT NOT NULL DEFAULT 'pending' CHECK(state IN ('pending','accepted','failed','expired','cancelled')),
 attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0 AND attempts<=3),
 first_attempt_at INTEGER,
 next_attempt_at INTEGER NOT NULL DEFAULT 0,
 resolved_at INTEGER,
 created_at INTEGER NOT NULL,
 expires_at INTEGER NOT NULL,
 UNIQUE(scope_hash,connection_id,dedupe),
 CHECK((kind='reminder')=(inbox_id IS NOT NULL)),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connections(tenant_id,id) ON DELETE CASCADE,
 FOREIGN KEY(tenant_id,connection_id,inbox_id) REFERENCES inbox(tenant_id,connection_id,id) ON DELETE CASCADE
);
CREATE INDEX line_followups_pending ON line_followups(tenant_id,connection_id,scope_hash,state,next_attempt_at);
