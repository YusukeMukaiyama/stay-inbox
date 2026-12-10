CREATE INDEX inbox_expiry ON inbox(expires_at);
CREATE INDEX audit_expiry ON audit_events(created_at);
DROP INDEX audit_tenant;
CREATE INDEX audit_tenant ON audit_events(tenant_id,created_at,id);
CREATE INDEX usage_expiry ON usage(bucket);
CREATE INDEX inbox_page ON inbox(tenant_id,created_at,id);
CREATE INDEX inbox_ambiguous ON inbox(status,connection_id);

-- The documented MVP admission ceiling is enforced for inserts AND reconnects.
-- Single SQLite statements serialize admission; concurrent OAuth callbacks cannot overbook.
CREATE TRIGGER connection_capacity_insert BEFORE INSERT ON connections
WHEN NEW.status <> 'disconnected' AND
  (SELECT COUNT(*) FROM connections WHERE status <> 'disconnected') >= 100
BEGIN SELECT RAISE(ABORT,'connection_capacity_exceeded'); END;
CREATE TRIGGER connection_capacity_reconnect BEFORE UPDATE OF status ON connections
WHEN OLD.status = 'disconnected' AND NEW.status <> 'disconnected' AND
  (SELECT COUNT(*) FROM connections WHERE status <> 'disconnected') >= 100
BEGIN SELECT RAISE(ABORT,'connection_capacity_exceeded'); END;
