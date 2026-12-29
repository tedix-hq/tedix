CREATE INDEX CONCURRENTLY "idx_work_item_comments_find_body" ON "work_item_comments" USING gin (to_tsvector('simple'::regconfig, regexp_replace(body, '[^[:alnum:]]+'::text, ' '::text, 'g'::text)));
