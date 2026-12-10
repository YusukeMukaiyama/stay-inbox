-- Record the old overdue backlog in a new table without updating existing delivery data.
-- New stop decisions go in the same table so planning cannot recreate the same reminder.
CREATE TABLE notification_reminder_stops AS
SELECT e.id AS event_id, e.tenant_id, CAST('pre_upgrade_backlog' AS TEXT) AS reason
FROM notification_events e
WHERE e.expires_at>unixepoch()*1000 AND (
  EXISTS(SELECT 1 FROM notification_deliveries d
    WHERE d.event_id=e.id AND d.kind='reminder' AND d.batch_id IS NULL)
  OR EXISTS(
    SELECT 1 FROM notification_deliveries d JOIN notification_batches b ON b.id=d.batch_id
    WHERE d.event_id=e.id AND d.kind='inquiry' AND b.state='accepted'
      AND b.first_attempt_at<=(unixepoch()-7200)*1000
  )
);

CREATE UNIQUE INDEX notification_reminder_stop_event ON notification_reminder_stops(event_id);
