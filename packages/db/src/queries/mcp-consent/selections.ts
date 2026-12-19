import { and, asc, eq, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import {
	mcpConsentGrants as d1McpConsentGrants,
	mcpConsentSelections as d1McpConsentSelections,
	type McpConsentSelectionRow,
} from "../../schema/mcp-consent";
import {
	grantKeyCondition,
	type McpConsentSelectionKey,
} from "./grant-conditions";

export interface ReplaceMcpConsentSelectionParams extends McpConsentSelectionKey {
	appId: string;
	revision: string;
	status: McpConsentSelectionRow["status"];
	clientName?: string | null;
	device?: string | null;
	selectedTenantIds: string[];
	approvedScopes: string[];
	selectedTools?: string[] | null;
}

/**
 * One D1 batch swaps the latest revision and replaces every grant for the key:
 * a revocation removes all of them, an active replacement leaves only itself.
 * The API generates a fresh revision before every replacement or revocation.
 */
export async function replaceMcpConsentSelection(
	db: DbQueryClient,
	input: ReplaceMcpConsentSelectionParams,
): Promise<McpConsentSelectionRow> {
	const mcpConsentGrants = coreTable(db, d1McpConsentGrants);
	const mcpConsentSelections = coreTable(db, d1McpConsentSelections);
	const now = new Date().toISOString();
	const upsert = db
		.insert(mcpConsentSelections)
		.values({ ...input, updatedAt: now })
		.onConflictDoUpdate({
			target: [
				mcpConsentSelections.descopeUserId,
				mcpConsentSelections.mcpServerId,
				mcpConsentSelections.clientId,
			],
			set: {
				appId: input.appId,
				clientName: input.clientName ?? null,
				device: input.device ?? null,
				revision: input.revision,
				status: input.status,
				selectedTenantIds: input.selectedTenantIds,
				approvedScopes: input.approvedScopes,
				selectedTools: input.selectedTools ?? null,
				updatedAt: now,
			},
		})
		.returning();
	const clear = db.delete(mcpConsentGrants).where(grantKeyCondition(db, input));
	const [[row]] =
		input.status === "active"
			? await db.batch([
					upsert,
					clear,
					db.insert(mcpConsentGrants).values({
						descopeUserId: input.descopeUserId,
						mcpServerId: input.mcpServerId,
						clientId: input.clientId,
						revision: input.revision,
						appId: input.appId,
						clientName: input.clientName ?? null,
						device: input.device ?? null,
						selectedTenantIds: input.selectedTenantIds,
						approvedScopes: input.approvedScopes,
						selectedTools: input.selectedTools ?? null,
						createdAt: now,
					}),
				])
			: await db.batch([upsert, clear]);
	if (!row) throw new Error("Failed to replace MCP consent selection");
	return row;
}

export async function getMcpConsentSelection(
	db: DbQueryClient,
	key: McpConsentSelectionKey,
): Promise<McpConsentSelectionRow | null> {
	const mcpConsentSelections = coreTable(db, d1McpConsentSelections);
	const [row] = await db
		.select()
		.from(mcpConsentSelections)
		.where(
			and(
				eq(mcpConsentSelections.descopeUserId, key.descopeUserId),
				eq(mcpConsentSelections.mcpServerId, key.mcpServerId),
				eq(mcpConsentSelections.clientId, key.clientId),
			),
		)
		.limit(1);
	return row ?? null;
}

/** Subject ownership and resource boundaries are applied before pagination. */
export async function listMcpConsentSelections(
	db: DbQueryClient,
	input: {
		descopeUserId: string;
		mcpServerId?: string;
		limit: number;
		offset: number;
	},
) {
	const mcpConsentSelections = coreTable(db, d1McpConsentSelections);
	return db
		.select()
		.from(mcpConsentSelections)
		.where(
			and(
				eq(mcpConsentSelections.descopeUserId, input.descopeUserId),
				input.mcpServerId
					? eq(mcpConsentSelections.mcpServerId, input.mcpServerId)
					: undefined,
			),
		)
		.orderBy(asc(mcpConsentSelections.clientId))
		.limit(input.limit)
		.offset(input.offset);
}

/**
 * Disable only an existing owned revision, even when its OAuth client was
 * removed. The same batch removes every grant for the key once the fence moved.
 */
export async function disableMcpConsentSelection(
	db: DbQueryClient,
	input: McpConsentSelectionKey & {
		expectedRevision: string;
		revision: string;
	},
) {
	const mcpConsentGrants = coreTable(db, d1McpConsentGrants);
	const mcpConsentSelections = coreTable(db, d1McpConsentSelections);
	const disable = db
		.update(mcpConsentSelections)
		.set({
			status: "revoked",
			revision: input.revision,
			selectedTenantIds: [],
			approvedScopes: [],
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(mcpConsentSelections.descopeUserId, input.descopeUserId),
				eq(mcpConsentSelections.mcpServerId, input.mcpServerId),
				eq(mcpConsentSelections.clientId, input.clientId),
				eq(mcpConsentSelections.revision, input.expectedRevision),
			),
		)
		.returning();
	const clear = db
		.delete(mcpConsentGrants)
		.where(
			and(
				grantKeyCondition(db, input),
				sql`EXISTS (SELECT 1 FROM ${mcpConsentSelections} WHERE ${mcpConsentSelections.descopeUserId} = ${input.descopeUserId} AND ${mcpConsentSelections.mcpServerId} = ${input.mcpServerId} AND ${mcpConsentSelections.clientId} = ${input.clientId} AND ${mcpConsentSelections.revision} = ${input.revision} AND ${mcpConsentSelections.status} = 'revoked')`,
			),
		);
	const [[row]] = await db.batch([disable, clear]);
	return row ?? null;
}
