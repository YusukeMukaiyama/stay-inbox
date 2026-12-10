-- NULL preserves the unknown route provenance of existing email batches.
ALTER TABLE notification_batches ADD COLUMN line_fallback INTEGER CHECK(line_fallback IN (0,1));
