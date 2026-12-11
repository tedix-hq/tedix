CREATE VIRTUAL TABLE work_item_text_search USING fts5(title, description, content='', tokenize='unicode61 remove_diacritics 0');
--> statement-breakpoint
CREATE TRIGGER work_item_text_search_insert AFTER INSERT ON work_items
BEGIN
  INSERT INTO work_item_text_search(rowid, title, description) VALUES (NEW.rowid, NEW.title, NEW.description);
END;
--> statement-breakpoint
CREATE TRIGGER work_item_text_search_delete AFTER DELETE ON work_items
BEGIN
  INSERT INTO work_item_text_search(work_item_text_search, rowid, title, description) VALUES ('delete', OLD.rowid, OLD.title, OLD.description);
END;
--> statement-breakpoint
CREATE TRIGGER work_item_text_search_update AFTER UPDATE ON work_items
WHEN OLD.title IS NOT NEW.title OR OLD.description IS NOT NEW.description OR OLD.rowid != NEW.rowid
BEGIN
  INSERT INTO work_item_text_search(work_item_text_search, rowid, title, description) VALUES ('delete', OLD.rowid, OLD.title, OLD.description);
  INSERT INTO work_item_text_search(rowid, title, description) VALUES (NEW.rowid, NEW.title, NEW.description);
END;
--> statement-breakpoint
INSERT INTO work_item_text_search(rowid, title, description) SELECT rowid, title, description FROM work_items;
