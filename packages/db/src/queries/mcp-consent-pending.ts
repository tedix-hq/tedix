import {
	and,
	eq,
	exists,
	gt,
	notExists,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../core-store/client";
import { coreStore, jsonParameter } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	mcpConsentGrants as d1McpConsentGrants,
	mcpConsentSelections as d1McpConsentSelections,
	mcpConsentPending as d1McpConsentPending,
	type NewMcpConsentPendingRow,
} from "../schema/mcp-consent";
import {
	grantIdleCondition,
	type McpConsentSelectionKey,
} from "./mcp-consent/grant-conditions";
import { listMcpConsentGrants } from "./mcp-consent/grants";

export async function stageMcpConsentPending(
	db: DbQueryClient,
	input: NewMcpConsentPendingRow,
) {
	const previous = await listMcpConsentGrants(db, input);
	// A step-up adds permissions without moving authority between organizations
	// or changing the ceiling of an already-issued installation revision.
	const approvedScopes = [
		...new Set([
			...input.approvedScopes,
			...previous.flatMap((grant) =>
				grant.appId === input.appId &&
				JSON.stringify([...grant.selectedTenantIds].sort()) ===
					JSON.stringify([...input.selectedTenantIds].sort())
					? grant.approvedScopes
					: [],
			),
		]),
	].sort();
	const mcpConsentPending = coreTable(db, d1McpConsentPending);
	const [row] = await db
		.insert(mcpConsentPending)
		.values({ ...input, approvedScopes })
		.returning();
	if (!row) throw new Error("Failed to stage MCP consent candidate");
	return row;
}

export async function getMcpConsentPending(
	db: DbQueryClient,
	key: McpConsentSelectionKey & { revision: string },
) {
	const mcpConsentPending = coreTable(db, d1McpConsentPending);
	const [row] = await db
		.select()
		.from(mcpConsentPending)
		.where(
			and(
				eq(mcpConsentPending.descopeUserId, key.descopeUserId),
				eq(mcpConsentPending.mcpServerId, key.mcpServerId),
				eq(mcpConsentPending.clientId, key.clientId),
				eq(mcpConsentPending.revision, key.revision),
			),
		)
		.limit(1);
	return row ?? null;
}

/**
 * One D1 batch adds the immutable candidate as another active grant. The
 * predecessor fence passes while the revision seen at staging is still the
 * latest decision or still an active grant, so concurrent installs of one
 * client can each activate; a revocation since staging removed every grant and
 * moved the fence, so a stale candidate cannot resurrect access. Sign-ins idle
 * past MCP_CONSENT_GRANT_IDLE_TTL_MS are deleted; live ones are never pruned.
 */
export async function promoteMcpConsentPending(
	db: DbQueryClient,
	input: McpConsentSelectionKey & {
		appId: string;
		revision: string;
		expectedActiveRevision: string | null;
		approvedScopes: string[];
		selectedTenantIds: string[];
	},
) {
	const now = new Date().toISOString();
	const pg = coreStore(db) === "postgres";
	const selections = coreTable(db, d1McpConsentSelections);
	const grants = coreTable(db, d1McpConsentGrants);
	const selectionKey = and(
		eq(selections.descopeUserId, input.descopeUserId),
		eq(selections.mcpServerId, input.mcpServerId),
		eq(selections.clientId, input.clientId),
	);
	const grantKey = and(
		eq(grants.descopeUserId, input.descopeUserId),
		eq(grants.mcpServerId, input.mcpServerId),
		eq(grants.clientId, input.clientId),
	);
	const g = alias(grants, "g");
	const fence = (selection: {
		revision: SQLWrapper;
		status: SQLWrapper;
		descopeUserId: SQLWrapper;
		mcpServerId: SQLWrapper;
		clientId: SQLWrapper;
	}) =>
		or(
			sql`${selection.revision} = ${input.expectedActiveRevision}`,
			and(
				sql`${selection.status} = 'active'`,
				exists(
					db
						.select({ one: sql`1` })
						.from(g)
						.where(
							and(
								sql`${g.descopeUserId} = ${selection.descopeUserId}`,
								sql`${g.mcpServerId} = ${selection.mcpServerId}`,
								sql`${g.clientId} = ${selection.clientId}`,
								sql`${g.revision} = ${input.expectedActiveRevision}`,
							),
						),
				),
			),
		);
	const p = alias(coreTable(db, d1McpConsentPending), "p");
	const a = alias(selections, "a");
	const sameClient = and(
		eq(a.descopeUserId, p.descopeUserId),
		eq(a.mcpServerId, p.mcpServerId),
		eq(a.clientId, p.clientId),
	);
	const promote = db
		.insert(selections)
		.select(
			db
				.select({
					descopeUserId: p.descopeUserId,
					mcpServerId: p.mcpServerId,
					clientId: p.clientId,
					appId: p.appId,
					clientName: p.clientName,
					device: p.device,
					revision: p.revision,
					status: sql<"active">`'active'`.as("status"),
					selectedTenantIds: p.selectedTenantIds,
					approvedScopes: p.approvedScopes,
					selectedTools: p.selectedTools,
					createdAt: sql<string>`${now}`.as("created_at"),
					updatedAt: sql<string>`${now}`.as("updated_at"),
				})
				.from(p)
				.where(
					and(
						eq(p.descopeUserId, input.descopeUserId),
						eq(p.mcpServerId, input.mcpServerId),
						eq(p.clientId, input.clientId),
						eq(p.appId, input.appId),
						eq(p.revision, input.revision),
						pg
							? sql`${p.expectedActiveRevision} IS NOT DISTINCT FROM ${input.expectedActiveRevision}::text`
							: sql`${p.expectedActiveRevision} IS ${input.expectedActiveRevision}`,
						gt(p.expiresAt, now),
						sql`${p.selectedTenantIds} = ${jsonParameter(db, [...input.selectedTenantIds].sort())}`,
						sql`${p.approvedScopes} = ${jsonParameter(db, [...input.approvedScopes].sort())}`,
						or(
							and(
								pg
									? sql`${input.expectedActiveRevision}::text IS NULL`
									: sql`${input.expectedActiveRevision} IS NULL`,
								notExists(
									db
										.select({ one: sql`1` })
										.from(a)
										.where(sameClient),
								),
							),
							exists(
								db
									.select({ one: sql`1` })
									.from(a)
									.where(and(sameClient, fence(a))),
							),
						),
					),
				),
		)
		.onConflictDoUpdate({
			target: [
				selections.descopeUserId,
				selections.mcpServerId,
				selections.clientId,
			],
			set: {
				appId: sql`excluded.app_id`,
				clientName: sql`excluded.client_name`,
				device: sql`excluded.device`,
				revision: sql`excluded.revision`,
				status: sql`excluded.status`,
				selectedTenantIds: sql`excluded.selected_tenant_ids`,
				approvedScopes: sql`excluded.approved_scopes`,
				selectedTools: sql`excluded.selected_tools`,
				updatedAt: sql`excluded.updated_at`,
			},
			setWhere: fence(selections),
		})
		.returning({ revision: selections.revision });
	// Only a selection this batch just activated yields a grant.
	const grant = db
		.insert(grants)
		.select(
			db
				.select({
					descopeUserId: selections.descopeUserId,
					mcpServerId: selections.mcpServerId,
					clientId: selections.clientId,
					revision: selections.revision,
					appId: selections.appId,
					clientName: selections.clientName,
					device: selections.device,
					selectedTenantIds: selections.selectedTenantIds,
					approvedScopes: selections.approvedScopes,
					selectedTools: selections.selectedTools,
					createdAt: sql<string>`${now}`.as("created_at"),
				})
				.from(selections)
				.where(
					and(
						selectionKey,
						eq(selections.revision, input.revision),
						eq(selections.status, "active"),
						eq(selections.updatedAt, now),
					),
				),
		)
		.onConflictDoNothing();
	// Sign-ins idle past the TTL are removed instead of pruned by count; an
	// active installation keeps refreshing last_used_at so it never lapses.
	const expire = db.delete(grants).where(and(grantKey, grantIdleCondition(db)));
	// An activated candidate is no longer staged; left behind, it would count
	// as in use and keep the provider consent after the app is disabled.
	const pending = coreTable(db, d1McpConsentPending);
	const consumed = db.delete(pending).where(
		and(
			eq(pending.descopeUserId, input.descopeUserId),
			eq(pending.mcpServerId, input.mcpServerId),
			eq(pending.clientId, input.clientId),
			eq(pending.revision, input.revision),
			exists(
				db
					.select({ one: sql`1` })
					.from(grants)
					.where(and(grantKey, eq(grants.revision, input.revision))),
			),
		),
	);
	const [rows] = await db.batch([promote, grant, expire, consumed]);
	return rows.length === 1;
}
