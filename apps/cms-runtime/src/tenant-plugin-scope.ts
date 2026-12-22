import type { CmsRestoreFenceIdentity } from "./tenant-restore-permit-queries";

/** The parent owns this binding; it is never forwarded to a tenant or plugin Worker. */
export interface PluginDatabaseEnv {
	DB_DO: DurableObjectNamespace;
}

export interface TenantPluginScope {
	/** Resolved by the parent CMS router, never supplied by plugin code. */
	tenantSlug: string;
	siteId: string;
	restoreEpoch: number;
	pluginId: string;
	pluginVersion: string;
	/** Plugin-owned KV only; broader Emdash host capabilities remain unsupported. */
	grants: Array<"kv:read" | "kv:write">;
}

export interface PluginDbStub {
	queryWithRestorePermit(
		identity: CmsRestoreFenceIdentity,
		sql: string,
		params?: unknown[],
	): Promise<{ rows: Record<string, unknown>[] }>;
	query(
		sql: string,
		params?: unknown[],
	): Promise<{ rows: Record<string, unknown>[] }>;
}

export const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}$/;

export function validateScope(scope: TenantPluginScope): void {
	if (!SLUG_PATTERN.test(scope.tenantSlug))
		throw new Error("Invalid plugin tenant scope");
	if (
		!scope.siteId ||
		!Number.isSafeInteger(scope.restoreEpoch) ||
		scope.restoreEpoch < 0 ||
		!scope.pluginId ||
		!scope.pluginVersion
	) {
		throw new Error("Incomplete plugin scope");
	}
}

const MAX_VALUE_BYTES = 64 * 1024;

export function encodeValue(value: unknown): string {
	const encoded = JSON.stringify(value);
	if (
		encoded === undefined ||
		new TextEncoder().encode(encoded).byteLength > MAX_VALUE_BYTES
	) {
		throw new Error("Invalid plugin KV value");
	}
	return encoded;
}
