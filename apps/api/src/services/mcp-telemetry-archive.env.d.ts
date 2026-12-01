/** Optional private production binding for the EU Workers Logpush archive. */
interface CloudflareEnv {
	MCP_TELEMETRY_ARCHIVE?: Pick<R2Bucket, "get" | "list">;
}
