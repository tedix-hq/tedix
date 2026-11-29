/** Set to "1" to trial a three-connection Postgres pool on attention RPCs. */
interface CloudflareEnv {
	CORE_ATTENTION_POOL_CANARY?: string;
}
