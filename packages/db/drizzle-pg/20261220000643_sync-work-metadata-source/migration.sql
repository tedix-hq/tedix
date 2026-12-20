-- D1 generates this source key from metadata. Postgres keeps the same indexed
-- column writable so core-copy can still supply the D1 value.
CREATE FUNCTION sync_work_item_metadata_source() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	NEW.metadata_source := NEW.metadata ->> 'source';
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER work_items_sync_metadata_source
BEFORE INSERT OR UPDATE OF metadata, metadata_source ON work_items
FOR EACH ROW EXECUTE FUNCTION sync_work_item_metadata_source();
--> statement-breakpoint
UPDATE work_items
SET metadata_source = metadata ->> 'source'
WHERE metadata_source IS DISTINCT FROM (metadata ->> 'source');
