-- An approved mailbox/window read budget survives organization deletion and reconnection.
-- Store only a scope hash and count; retire this ledger when the pilot environment is removed.
CREATE TABLE pilot_read_budgets (
  scope_hash TEXT PRIMARY KEY,
  value INTEGER NOT NULL CHECK(value >= 0)
);
