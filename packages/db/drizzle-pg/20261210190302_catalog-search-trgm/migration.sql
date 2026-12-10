-- Catalog search on Postgres matched each column with translate() ... LIKE
-- '%term%', which no index can serve: every search read all apps and all tool
-- descriptions, twice (count and page), and hit the statement timeout once
-- Atlas grew the catalog past 30,000 apps (Work 01139de6). Each trigram GIN
-- index serves one folded search text in queries/catalog/list-apps.ts; the
-- expressions must stay identical to APP_SEARCH_TEXT, TOOL_NAME_TEXT and
-- TOOL_DESCRIPTION_TEXT there. pg_trgm comes from 20261129113642. Each index
-- builds CONCURRENTLY in its own statement so catalog writes continue.
CREATE INDEX CONCURRENTLY "app_catalog_search_trgm_idx" ON "catalog"."app_catalog" USING gin (translate(coalesce(name, '') || E'\x1f' || coalesce(description, '') || E'\x1f' || coalesce(developer, '') || E'\x1f' || coalesce(slug, '') || E'\x1f' || coalesce(model_description, '') || E'\x1f' || coalesce(seo_description, '') || E'\x1f' || coalesce(keywords_for_discovery::text, '') || E'\x1f' || coalesce(keywords_for_triggering::text, '') || E'\x1f' || coalesce(categories::text, '') || E'\x1f' || coalesce(sub_categories::text, ''), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "mcp_tools_name_title_trgm_idx" ON "catalog"."app_catalog_mcp_tools" USING gin (translate(coalesce(tool_name, '') || E'\x1f' || coalesce(title, ''), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') gin_trgm_ops) WHERE "removed_at" IS NULL;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "mcp_tools_description_trgm_idx" ON "catalog"."app_catalog_mcp_tools" USING gin (translate(coalesce(description, ''), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz') gin_trgm_ops) WHERE "removed_at" IS NULL;
