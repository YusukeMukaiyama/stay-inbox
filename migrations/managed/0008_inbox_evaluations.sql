-- Human ground truth for a retained inquiry. No mail, reply, free text or secrets.
-- These labels do not approve a reply, close the inquiry or change its judgment.
CREATE TABLE inbox_evaluations (
 tenant_id TEXT NOT NULL,
 connection_id TEXT NOT NULL,
 inbox_id TEXT NOT NULL,
 source_key TEXT NOT NULL,
 revision INTEGER NOT NULL CHECK(revision>0),
 property_id TEXT,
 config_revision INTEGER,
 facts_revision INTEGER,
 faq_revision INTEGER,
 label TEXT NOT NULL CHECK(label IN ('faq_answerable','faq_missing','human_required','not_question','unknown')),
 expected_faq_id TEXT,
 draft_quality TEXT NOT NULL CHECK(draft_quality IN ('correct','incorrect','unknown','no_draft')),
 actor_id TEXT NOT NULL,
 evaluated_at INTEGER NOT NULL,
 PRIMARY KEY(tenant_id,inbox_id),
 CHECK((label='faq_answerable' AND expected_faq_id IS NOT NULL AND property_id IS NOT NULL AND faq_revision IS NOT NULL)
    OR (label<>'faq_answerable' AND expected_faq_id IS NULL)),
 CHECK(draft_quality<>'correct' OR label='faq_answerable'),
 FOREIGN KEY(tenant_id,connection_id,inbox_id) REFERENCES inbox(tenant_id,connection_id,id) ON DELETE CASCADE,
 FOREIGN KEY(tenant_id,property_id,faq_revision,expected_faq_id) REFERENCES faq_versions(tenant_id,property_id,revision,faq_id) ON DELETE CASCADE
);
CREATE INDEX inbox_evaluations_recent ON inbox_evaluations(tenant_id,evaluated_at,inbox_id);
