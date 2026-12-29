-- The catalog numbers count listings by source. With the source in the index
-- they no longer read the wide listing rows, which took five seconds when the
-- rows were not in memory. The new index is built before the old one goes.
CREATE INDEX CONCURRENTLY "store_listings_app_source_idx" ON "catalog"."app_catalog_store_listings" ("catalog_app_id","source");--> statement-breakpoint
DROP INDEX CONCURRENTLY "catalog"."store_listings_catalog_app_idx";
