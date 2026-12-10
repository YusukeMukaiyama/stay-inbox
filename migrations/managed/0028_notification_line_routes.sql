-- Delivery work expires independently of the inbox. Keep the original LINE plan
-- and provider result until the inbox is purged so the daily audit can reconcile it.
CREATE TABLE notification_line_routes (
 inbox_id TEXT NOT NULL REFERENCES inbox(id) ON DELETE CASCADE,
 recipient_id TEXT NOT NULL,
 tenant_id TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
 planned_at INTEGER NOT NULL,
 accepted_at INTEGER,
 stop_reason TEXT,
 PRIMARY KEY(inbox_id,recipient_id)
);
CREATE INDEX notification_line_routes_tenant ON notification_line_routes(tenant_id,planned_at);
CREATE INDEX daily_audit_finding_source ON daily_audit_findings(tenant_id,category,source_ref);
