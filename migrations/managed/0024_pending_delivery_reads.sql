-- Index only the deliveries that still need batching. Existing records and
-- delivery state remain unchanged; the index also supports recipient lookups.
CREATE INDEX notification_deliveries_unbatched_recipient
  ON notification_deliveries(recipient_id, kind, event_id) WHERE batch_id IS NULL;

-- Match a specific inquiry before ordering its guest messages. The existing
-- tenant/connection index otherwise scans messages from unrelated inquiries.
CREATE INDEX airbnb_guest_inbox_lookup
  ON airbnb_message_links(tenant_id, inbox_id, connection_id, speaker, sent_at DESC, id DESC)
  WHERE inbox_id IS NOT NULL;
