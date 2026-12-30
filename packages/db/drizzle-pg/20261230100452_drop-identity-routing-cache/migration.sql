-- Nothing reads or writes the routing cache since its code and triggers were removed.
-- Row 1 of auth_context_cache_state stays: sign-in checks still use it.
SET LOCAL lock_timeout = '2s';--> statement-breakpoint
DROP TABLE "identity_routing_cache_keys";--> statement-breakpoint
DELETE FROM auth_context_cache_state WHERE id = 2;
