// The bindings this Worker uses, declared explicitly. `cloudflare.config.ts` is
// their source of truth; ops deploy values supply real ids at deploy time.
export interface Env {
	/** Postgres target reached through Cloudflare Hyperdrive. */
	HYPERDRIVE: Hyperdrive;
	/** Shared secret for the admin endpoints (Bearer or x-tedix-core-copy-token). */
	CORE_COPY_ADMIN_TOKEN?: string;
	ENVIRONMENT: string;
	GIT_SHA: string;
}
