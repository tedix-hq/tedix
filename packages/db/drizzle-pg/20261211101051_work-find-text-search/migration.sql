CREATE INDEX CONCURRENTLY idx_work_items_find_title ON work_items USING gin (to_tsvector('simple', regexp_replace(title, '[^[:alnum:]]+', ' ', 'g')));
--> statement-breakpoint
CREATE INDEX CONCURRENTLY idx_work_items_find_description ON work_items USING gin (to_tsvector('simple', regexp_replace(description, '[^[:alnum:]]+', ' ', 'g')));
