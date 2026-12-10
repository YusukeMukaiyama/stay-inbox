-- Historical Airbnb cases are reference data only. They are intentionally not
-- read by the Jev FAQ selection path (`faq_versions`).
CREATE TABLE historical_case_imports (
 id TEXT PRIMARY KEY,
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 source_name TEXT NOT NULL,
 source_as_of TEXT NOT NULL,
 source_message_total INTEGER NOT NULL CHECK(source_message_total >= 0),
 question_message_total INTEGER NOT NULL CHECK(question_message_total >= 0),
 non_question_message_total INTEGER NOT NULL CHECK(non_question_message_total >= 0),
 storage_policy TEXT NOT NULL CHECK(storage_policy IN ('redacted_summary_only')),
 created_at INTEGER NOT NULL
);
CREATE INDEX historical_case_import_tenant ON historical_case_imports(tenant_id,created_at);

-- Covers every message in an import by property while keeping no raw message
-- text or guest personal data in the durable reference dataset.
CREATE TABLE historical_case_coverage (
 import_id TEXT NOT NULL REFERENCES historical_case_imports(id) ON DELETE CASCADE,
 property_scope TEXT NOT NULL,
 message_total INTEGER NOT NULL CHECK(message_total >= 0),
 question_message_total INTEGER NOT NULL CHECK(question_message_total >= 0),
 non_question_message_total INTEGER NOT NULL CHECK(non_question_message_total >= 0),
 PRIMARY KEY(import_id,property_scope)
);

CREATE TABLE historical_case_clusters (
 id TEXT PRIMARY KEY,
 import_id TEXT NOT NULL REFERENCES historical_case_imports(id) ON DELETE CASCADE,
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 property_scope TEXT NOT NULL,
 question_ref TEXT NOT NULL,
 question_summary TEXT NOT NULL,
 evidence_message_count INTEGER NOT NULL CHECK(evidence_message_count > 0),
 classification TEXT NOT NULL CHECK(classification IN ('faq_evidence','case_playbook','owner_confirmation','unclear')),
 faq_id TEXT,
 owner_confirmation_key TEXT,
 handling_note TEXT NOT NULL,
 status TEXT NOT NULL CHECK(status IN ('confirmed_faq','reference_only','pending_owner')),
 created_at INTEGER NOT NULL,
 UNIQUE(import_id,question_ref)
);
CREATE INDEX historical_case_cluster_tenant_property ON historical_case_clusters(tenant_id,property_scope,classification);
CREATE INDEX historical_case_cluster_import ON historical_case_clusters(import_id,question_ref);
