import type { DbClient } from "@tedix/db/client";
import { MAX_MCP_CONSENT_GRANTS_PER_CLIENT } from "@tedix/db/queries/mcp-consent/grants";
import { getMcpConsentResource } from "@tedix/db/queries/mcp-consent/verification";
import type { McpConsentGrantRow } from "@tedix/db/schema/mcp-consent";

/** SQLite CURRENT_TIMESTAMP rows read back without a zone; report ISO. */
function isoTimestamp(value: string | null | undefined): string | null {
	if (!value) return null;
	if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(value)) {
		const parsed = new Date(`${value.replace(" ", "T")}Z`);
		return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
	}
	return value;
}

type SignInRow = Pick<
	McpConsentGrantRow,
	| "mcpServerId"
	| "clientId"
	| "appId"
	| "revision"
	| "clientName"
	| "device"
	| "selectedTenantIds"
	| "approvedScopes"
	| "createdAt"
	| "lastUsedAt"
>;

export function toSignIn(row: SignInRow, serverSlug: string | null) {
	return {
		mcpServerId: row.mcpServerId,
		serverSlug,
		clientId: row.clientId,
		appId: row.appId,
		revision: row.revision,
		clientName: row.clientName,
		device: row.device,
		selectedTenantIds: row.selectedTenantIds,
		approvedScopes: row.approvedScopes,
		createdAt: isoTimestamp(row.createdAt) ?? row.createdAt,
		lastUsedAt: isoTimestamp(row.lastUsedAt),
	};
}

/** Resolve each distinct MCP server once per listing. */
export async function signInServerSlugs(
	db: DbClient,
	mcpServerIds: string[],
): Promise<Map<string, string | null>> {
	const slugs = new Map<string, string | null>();
	await Promise.all(
		[...new Set(mcpServerIds)].map(async (id) => {
			const resource = await getMcpConsentResource(db, { mcpServerId: id });
			slugs.set(id, resource?.slug ?? null);
		}),
	);
	return slugs;
}

export function signInCapWarning(rows: McpConsentGrantRow[]): boolean {
	const counts = new Map<string, number>();
	for (const row of rows) {
		const key = JSON.stringify([row.mcpServerId, row.clientId]);
		counts.set(key, (counts.get(key) ?? 0) + 1);
	}
	return [...counts.values()].some(
		(count) => count >= MAX_MCP_CONSENT_GRANTS_PER_CLIENT,
	);
}
