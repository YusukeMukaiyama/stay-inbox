-- Owner decisions collected from historical email, original FAQ material and
-- prior chat. Pending entries must never become Jev-answerable FAQ facts.
CREATE TABLE historical_case_owner_confirmations (
 id TEXT PRIMARY KEY,
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 import_id TEXT REFERENCES historical_case_imports(id) ON DELETE SET NULL,
 property_scope TEXT NOT NULL,
 confirmation_key TEXT NOT NULL,
 summary TEXT NOT NULL,
 source_kind TEXT NOT NULL CHECK(source_kind IN ('historical_email','faq_sheet','owner_chat','mixed')),
 status TEXT NOT NULL CHECK(status IN ('pending_owner','confirmed','retired')),
 created_at INTEGER NOT NULL,
 updated_at INTEGER NOT NULL,
 UNIQUE(tenant_id,confirmation_key)
);
CREATE INDEX historical_case_confirmation_tenant_status ON historical_case_owner_confirmations(tenant_id,status,property_scope);
