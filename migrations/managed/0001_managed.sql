PRAGMA foreign_keys = ON;

CREATE TABLE tenants (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','deleting')),
  created_at INTEGER NOT NULL
);
CREATE TABLE users (
  id TEXT PRIMARY KEY,
  google_sub TEXT NOT NULL UNIQUE,
  email_cipher TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE memberships (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK(role IN ('owner','reviewer','viewer')),
  PRIMARY KEY (tenant_id,user_id)
);
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  user_id TEXT NOT NULL,
  tenant_id TEXT NOT NULL,
  csrf TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  FOREIGN KEY (tenant_id,user_id) REFERENCES memberships(tenant_id,user_id) ON DELETE CASCADE
);
CREATE TABLE oauth_states (
  state_hash TEXT PRIMARY KEY,
  browser_hash TEXT NOT NULL,
  kind TEXT NOT NULL CHECK(kind IN ('login','gmail')),
  tenant_id TEXT,
  user_id TEXT,
  session_hash TEXT,
  nonce TEXT NOT NULL,
  verifier_cipher TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE connections (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  google_sub TEXT NOT NULL UNIQUE,
  email_hash TEXT NOT NULL UNIQUE,
  email_cipher TEXT NOT NULL,
  token_cipher TEXT,
  status TEXT NOT NULL CHECK(status IN ('active','reconnect_required','disconnected','degraded')),
  watch_expires_at INTEGER,
  watch_renewed_at INTEGER,
  last_sync_at INTEGER,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE (tenant_id,id)
);
CREATE TABLE properties (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  external_listing_id TEXT,
  mode TEXT NOT NULL DEFAULT 'draft_only' CHECK(mode IN ('draft_only','manual','auto')),
  config_revision INTEGER NOT NULL DEFAULT 1,
  facts_revision INTEGER NOT NULL DEFAULT 0,
  faq_revision INTEGER NOT NULL DEFAULT 0,
  facts_confirmed INTEGER NOT NULL DEFAULT 0 CHECK(facts_confirmed IN (0,1)),
  UNIQUE (tenant_id,id),
  UNIQUE (tenant_id,external_listing_id)
);
CREATE TABLE property_versions (
  tenant_id TEXT NOT NULL,
  property_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  facts_cipher TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id,property_id,revision),
  FOREIGN KEY (tenant_id,property_id) REFERENCES properties(tenant_id,id) ON DELETE CASCADE
);
CREATE TABLE config_versions (
  tenant_id TEXT NOT NULL,
  property_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id,property_id,revision),
  FOREIGN KEY (tenant_id,property_id) REFERENCES properties(tenant_id,id) ON DELETE CASCADE
);
CREATE TABLE faq_versions (
  tenant_id TEXT NOT NULL,
  property_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  faq_id TEXT NOT NULL,
  language TEXT NOT NULL CHECK(language IN ('en','ja')),
  category TEXT NOT NULL,
  patterns_json TEXT NOT NULL,
  template TEXT NOT NULL,
  auto_send_ok INTEGER NOT NULL CHECK(auto_send_ok IN (0,1)),
  approved_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id,property_id,revision,faq_id),
  FOREIGN KEY (tenant_id,property_id) REFERENCES properties(tenant_id,id) ON DELETE CASCADE
);
CREATE TABLE thread_bindings (
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  property_id TEXT NOT NULL,
  approved_by TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (tenant_id,connection_id,thread_id),
  FOREIGN KEY (tenant_id,connection_id) REFERENCES connections(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,property_id) REFERENCES properties(tenant_id,id) ON DELETE CASCADE
);
CREATE TABLE inbox (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL,
  connection_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  property_id TEXT,
  suggested_listing_id TEXT,
  config_revision INTEGER,
  facts_revision INTEGER,
  faq_revision INTEGER,
  faq_id TEXT,
  status TEXT NOT NULL CHECK(status IN ('review','draft_only','auto_ready','sending','sent','send_unknown','closed')),
  reason TEXT NOT NULL,
  urgent INTEGER NOT NULL DEFAULT 0 CHECK(urgent IN (0,1)),
  content_cipher TEXT,
  decision_json TEXT,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  UNIQUE (tenant_id,connection_id,message_id),
  FOREIGN KEY (tenant_id,connection_id) REFERENCES connections(tenant_id,id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id,property_id) REFERENCES properties(tenant_id,id) ON DELETE CASCADE
);
CREATE TABLE audit_events (
  id TEXT PRIMARY KEY,
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  property_id TEXT,
  connection_id TEXT,
  inbox_id TEXT,
  event TEXT NOT NULL,
  actor_id TEXT NOT NULL,
  faq_revision INTEGER,
  config_revision INTEGER,
  facts_revision INTEGER,
  decision_json TEXT,
  result TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE usage (
  tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  bucket TEXT NOT NULL,
  metric TEXT NOT NULL,
  value INTEGER NOT NULL CHECK(value >= 0),
  PRIMARY KEY(tenant_id,bucket,metric)
);
CREATE TABLE scheduler_state (id TEXT PRIMARY KEY, cursor TEXT NOT NULL);
CREATE INDEX inbox_review ON inbox(tenant_id,status,urgent,created_at);
CREATE INDEX audit_tenant ON audit_events(tenant_id,created_at);
CREATE INDEX connections_maintenance ON connections(status,id);
CREATE INDEX session_expiry ON sessions(expires_at);
CREATE INDEX state_expiry ON oauth_states(expires_at);
