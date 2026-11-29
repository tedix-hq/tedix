-- Work title search folds ASCII case with translate() and matches a literal
-- substring; strpos() over that expression cannot use an index, so every
-- search scans the organization's Work Items (Work 8552745b). A trigram GIN
-- index on the same expression serves an escaped LIKE '%needle%' exactly.
-- The index expression must stay identical to likeText in core-store/dialect.
-- pg_trgm is a trusted extension, and the index builds CONCURRENTLY on its
-- own so writes continue; each statement runs outside a transaction block.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "idx_work_items_title_trgm" ON "work_items" USING gin (translate("title", 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') gin_trgm_ops);
