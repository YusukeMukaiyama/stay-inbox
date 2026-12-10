-- Only new natural intake creates work. Existing host notices have no scheduled job.
CREATE TABLE host_faq_learning_jobs (
  notice_id TEXT PRIMARY KEY REFERENCES airbnb_message_links(id) ON DELETE CASCADE,
  due_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  source_key TEXT,
  context_key TEXT,
  CHECK ((source_key IS NULL) = (context_key IS NULL))
);
CREATE INDEX host_faq_learning_jobs_due ON host_faq_learning_jobs(due_at);
CREATE INDEX host_faq_learning_jobs_expiry ON host_faq_learning_jobs(expires_at);
