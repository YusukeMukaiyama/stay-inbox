-- A translation belongs to the same immutable FAQ revision as its source.
ALTER TABLE faq_versions ADD COLUMN translations_json TEXT;
