-- Match the D1 generated key while retaining the column supplied by core-copy.
CREATE FUNCTION sync_work_item_delegation_root() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
	NEW.delegation_root_id := NEW.metadata #>> '{childDelegation,rootId}';
	RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER work_items_sync_delegation_root
BEFORE INSERT OR UPDATE OF metadata, delegation_root_id ON work_items
FOR EACH ROW EXECUTE FUNCTION sync_work_item_delegation_root();
--> statement-breakpoint
UPDATE work_items
SET delegation_root_id = metadata #>> '{childDelegation,rootId}'
WHERE delegation_root_id IS DISTINCT FROM (metadata #>> '{childDelegation,rootId}');
