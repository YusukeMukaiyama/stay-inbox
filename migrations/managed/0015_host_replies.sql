-- Host messages are evidence, not new guest inquiries. Metadata contains no text.
CREATE TABLE airbnb_message_links (
 id TEXT PRIMARY KEY,
 tenant_id TEXT NOT NULL,
 connection_id TEXT NOT NULL,
 message_id TEXT NOT NULL,
 inbox_id TEXT REFERENCES inbox(id) ON DELETE CASCADE,
 conversation_hash TEXT,
 listing_id TEXT,
 speaker TEXT NOT NULL CHECK(speaker IN ('guest','host','unknown')),
 sent_at INTEGER,
 received_at INTEGER NOT NULL,
 content_cipher TEXT,
 expires_at INTEGER NOT NULL,
 UNIQUE(tenant_id,connection_id,message_id),
 FOREIGN KEY(tenant_id,connection_id) REFERENCES connections(tenant_id,id) ON DELETE CASCADE
);
CREATE INDEX airbnb_conversation_time ON airbnb_message_links(tenant_id,conversation_hash,speaker,sent_at);
CREATE INDEX airbnb_message_expiry ON airbnb_message_links(expires_at);
