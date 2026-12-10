-- Apply only after a60213cbac or a descendant serves catalog search and the
-- replacement lower(... COLLATE "C") indexes are in place.
-- Each concurrent drop runs separately. IF EXISTS allows a partial retry.
DROP INDEX CONCURRENTLY IF EXISTS "catalog"."app_catalog_search_trgm_idx";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "catalog"."mcp_tools_name_title_trgm_idx";
--> statement-breakpoint
DROP INDEX CONCURRENTLY IF EXISTS "catalog"."mcp_tools_description_trgm_idx";
