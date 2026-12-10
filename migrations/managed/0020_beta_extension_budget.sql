-- Keep the original budget/history identity when an owner extends the same run.
-- NULL preserves the existing identity until the first explicit extension.
ALTER TABLE mailbox_settings ADD COLUMN budget_ends_at INTEGER;
