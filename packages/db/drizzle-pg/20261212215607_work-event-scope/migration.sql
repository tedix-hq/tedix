-- Match the SQLite feed: historical events follow the Work Item's current scope.
BEGIN;
LOCK TABLE work_items, work_events IN SHARE ROW EXCLUSIVE MODE;

CREATE OR REPLACE FUNCTION set_work_event_scope() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  -- Serialize inserts with refiling, so a concurrent move cannot miss this event.
  -- Take the same lock as Work updates to avoid lock upgrades in write batches.
  SELECT item.project_id, item.objective_id
  INTO NEW.project_id, NEW.objective_id
  FROM work_items AS item
  WHERE item.org_id = NEW.org_id AND item.id = NEW.work_item_id
  FOR NO KEY UPDATE;
  RETURN NEW;
END;
$$;

CREATE OR REPLACE TRIGGER work_events_set_scope
BEFORE INSERT OR UPDATE OF org_id, work_item_id ON work_events
FOR EACH ROW EXECUTE FUNCTION set_work_event_scope();

CREATE OR REPLACE FUNCTION update_work_item_event_scope() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  UPDATE work_events
  SET project_id = NEW.project_id, objective_id = NEW.objective_id
  WHERE org_id = NEW.org_id AND work_item_id = NEW.id
    AND (project_id, objective_id) IS DISTINCT FROM (NEW.project_id, NEW.objective_id);
  RETURN NULL;
END;
$$;

CREATE OR REPLACE TRIGGER work_items_update_event_scope
AFTER UPDATE OF project_id, objective_id ON work_items
FOR EACH ROW
WHEN ((OLD.project_id, OLD.objective_id) IS DISTINCT FROM (NEW.project_id, NEW.objective_id))
EXECUTE FUNCTION update_work_item_event_scope();

UPDATE work_events AS event
SET project_id = item.project_id, objective_id = item.objective_id
FROM work_items AS item
WHERE item.org_id = event.org_id AND item.id = event.work_item_id
  AND (event.project_id, event.objective_id) IS DISTINCT FROM (item.project_id, item.objective_id);

COMMIT;
