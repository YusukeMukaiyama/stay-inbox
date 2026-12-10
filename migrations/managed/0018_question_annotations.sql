-- Display-only migration metadata. Does not touch inquiry ciphertext, notification sources or send state.
CREATE TABLE inbox_question_annotations (
 tenant_id TEXT NOT NULL,
 connection_id TEXT NOT NULL,
 inbox_id TEXT NOT NULL,
 source_hash TEXT NOT NULL CHECK(length(source_hash)=43),
 payload_cipher TEXT NOT NULL,
 created_at INTEGER NOT NULL,
 PRIMARY KEY(tenant_id,inbox_id),
 FOREIGN KEY(tenant_id,connection_id,inbox_id) REFERENCES inbox(tenant_id,connection_id,id) ON DELETE CASCADE
);
