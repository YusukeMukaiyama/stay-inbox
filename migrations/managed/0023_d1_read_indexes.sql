-- D1 rows_read reduction (2026-11-18). Indexes only: no table, column or data change,
-- so the Worker that is live now keeps working against the migrated database.
--
-- 1. Foreign-key child indexes. Deleting an expired inbox row (maintenance, hourly) cascades to
--    these tables. Without an index on the child column SQLite scans the whole child table once
--    per deleted inbox row, so the daily read count grew with the square of the mail volume.
CREATE INDEX airbnb_message_links_inbox ON airbnb_message_links(inbox_id) WHERE inbox_id IS NOT NULL;
CREATE INDEX inquiry_identities_inbox ON inquiry_identities(inbox_id) WHERE inbox_id IS NOT NULL;
CREATE INDEX inquiry_sources_inbox ON inquiry_sources(inbox_id);
CREATE INDEX line_followups_inbox ON line_followups(inbox_id) WHERE inbox_id IS NOT NULL;
-- Deleting an old notification batch checks this child table for every deleted batch.
CREATE INDEX notification_deliveries_batch ON notification_deliveries(batch_id) WHERE batch_id IS NOT NULL;
--
-- 2. Operator snapshot (every 5 minutes when the monitor is on): urgent inbox rows only. Keyed by
--    status first so the planner prefers it over inbox_ambiguous even without ANALYZE statistics.
CREATE INDEX inbox_urgent_open ON inbox(status,expires_at) WHERE urgent=1;
--
-- 3. Audit events by kind: the send-state guard (ops-staging status/deploy/migrate) and ignored-mail counts.
CREATE INDEX audit_event_kind ON audit_events(event,created_at);
--
-- 4. Expiry sweeps run by maintenance() for tables that grow with mail volume.
CREATE INDEX notification_event_expiry ON notification_events(expires_at);
CREATE INDEX notification_batch_created ON notification_batches(created_at);
CREATE INDEX notification_batch_pending_expiry ON notification_batches(expires_at) WHERE state='pending';
CREATE INDEX line_delivery_report_content_expiry ON line_delivery_reports(content_expires_at) WHERE payload_cipher IS NOT NULL;
CREATE INDEX line_delivery_report_retain ON line_delivery_reports(retain_until);
CREATE INDEX line_outbox_pending_expiry ON line_outbox(expires_at) WHERE state='pending';
CREATE INDEX inquiry_identity_unbound_expiry ON inquiry_identities(expires_at) WHERE inbox_id IS NULL;
