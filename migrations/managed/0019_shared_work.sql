-- Shared follow-through is separate from whether a guest needs a reply.
CREATE TABLE inbox_shared_work (
 tenant_id TEXT NOT NULL,
 connection_id TEXT NOT NULL,
 inbox_id TEXT NOT NULL,
 state TEXT NOT NULL CHECK(state IN ('pending','in_progress','handoff','done')),
 assignee_id TEXT,
 note_cipher TEXT NOT NULL,
 origin TEXT NOT NULL CHECK(origin IN ('manual','submission_review')),
 revision INTEGER NOT NULL CHECK(revision>0),
 updated_by TEXT,
 updated_at INTEGER NOT NULL,
 mutation_id TEXT NOT NULL,
 PRIMARY KEY(tenant_id,inbox_id),
 FOREIGN KEY(tenant_id,connection_id,inbox_id) REFERENCES inbox(tenant_id,connection_id,id) ON DELETE CASCADE
);
