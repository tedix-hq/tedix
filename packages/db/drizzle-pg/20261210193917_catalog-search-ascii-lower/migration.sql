-- The trigram indexes from 20261210190302 serve translate(...) folded text.
-- A search still rechecks every candidate row, and translate() over long app
-- descriptions cost about 0.2 ms a row: a term found in a few thousand apps
-- ("mail", "email") still hit the statement timeout (Work d73a062b).
-- lower(... COLLATE "C") folds the same ASCII letters, as SQLite LOWER() does,
-- about 40 times faster. Each index serves one folded search text in
-- queries/catalog/list-apps.ts; the expressions must stay identical to
-- APP_SEARCH_TEXT, TOOL_NAME_TEXT and TOOL_DESCRIPTION_TEXT there. Each builds
-- CONCURRENTLY in its own statement so catalog writes continue. The three
-- translate() indexes stay until a separately reviewed migration drops them.
CREATE INDEX CONCURRENTLY "app_catalog_search_lower_trgm_idx" ON "catalog"."app_catalog" USING gin (lower((coalesce(name, '') || E'\x1f' || coalesce(description, '') || E'\x1f' || coalesce(developer, '') || E'\x1f' || coalesce(slug, '') || E'\x1f' || coalesce(model_description, '') || E'\x1f' || coalesce(seo_description, '') || E'\x1f' || coalesce(keywords_for_discovery::text, '') || E'\x1f' || coalesce(keywords_for_triggering::text, '') || E'\x1f' || coalesce(categories::text, '') || E'\x1f' || coalesce(sub_categories::text, '')) COLLATE "C") gin_trgm_ops);
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "mcp_tools_name_title_lower_trgm_idx" ON "catalog"."app_catalog_mcp_tools" USING gin (lower((coalesce(tool_name, '') || E'\x1f' || coalesce(title, '')) COLLATE "C") gin_trgm_ops) WHERE "removed_at" IS NULL;
--> statement-breakpoint
CREATE INDEX CONCURRENTLY "mcp_tools_description_lower_trgm_idx" ON "catalog"."app_catalog_mcp_tools" USING gin (lower((coalesce(description, '')) COLLATE "C") gin_trgm_ops) WHERE "removed_at" IS NULL;
