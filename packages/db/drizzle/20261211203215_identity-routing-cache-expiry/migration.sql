-- Only the D1 cache key directory serves KV deletion. This index supports
-- the scheduled rowid sweep and is not needed on the Postgres schema copy.
CREATE INDEX idx_identity_routing_cache_keys_expiry ON identity_routing_cache_keys (expires_at);
