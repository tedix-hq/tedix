import { and, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import { mcpConsentGrants as d1McpConsentGrants } from "../../schema/mcp-consent";

export interface McpConsentSelectionKey {
	descopeUserId: string;
	mcpServerId: string;
	clientId: string;
}

/**
 * Sign-ins unused this long expire. Replaces the old silent per-client cap:
 * an active sign-in refreshes `last_used_at`, so only abandoned ones lapse.
 */
const MCP_CONSENT_GRANT_IDLE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** `last_used_at` is refreshed at most this often; writes stay off the hot path. */
export const MCP_CONSENT_GRANT_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

function grantIdleCutoff(nowMs = Date.now()) {
	// SQLite CURRENT_TIMESTAMP rows and ISO strings both parse through
	// datetime(); the bound is emitted in the normalized comparison format.
	return new Date(nowMs - MCP_CONSENT_GRANT_IDLE_TTL_MS)
		.toISOString()
		.replace("T", " ")
		.slice(0, 19);
}

export function grantIdleCondition(db: object) {
	const mcpConsentGrants = coreTable(db, d1McpConsentGrants);
	if (coreStore(db) === "postgres") {
		// Stored stamps are ISO or `YYYY-MM-DD HH:MM:SS` UTC text; compare instants.
		// An unreadable stamp is NULL, as datetime() makes it on D1.
		const used = sql`COALESCE(${mcpConsentGrants.lastUsedAt}, ${mcpConsentGrants.createdAt})`;
		return sql`CASE WHEN pg_input_is_valid(${used}, 'timestamp with time zone') THEN date_trunc('second', CASE WHEN ${used} ~ '(Z|z|[+-][0-9]{2}:?[0-9]{2})$' THEN ${used}::timestamptz ELSE ${used}::timestamp AT TIME ZONE 'UTC' END) END < (${grantIdleCutoff()}::timestamp AT TIME ZONE 'UTC')`;
	}
	return sql`datetime(COALESCE(${mcpConsentGrants.lastUsedAt}, ${mcpConsentGrants.createdAt})) < ${grantIdleCutoff()}`;
}

/** Grants still inside the idle window count as live; expired ones do not. */
export function grantLiveCondition(db: object) {
	return sql`NOT (${grantIdleCondition(db)})`;
}

export function grantKeyCondition(db: object, key: McpConsentSelectionKey) {
	const mcpConsentGrants = coreTable(db, d1McpConsentGrants);
	return and(
		eq(mcpConsentGrants.descopeUserId, key.descopeUserId),
		eq(mcpConsentGrants.mcpServerId, key.mcpServerId),
		eq(mcpConsentGrants.clientId, key.clientId),
	);
}
