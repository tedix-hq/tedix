import { and, desc, eq, gt, sql, type SQLWrapper } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	mcpConsentGrants as d1McpConsentGrants,
	mcpConsentPending as d1McpConsentPending,
	mcpConsentSelections as d1McpConsentSelections,
	type McpConsentGrantRow,
} from "../../schema/mcp-consent";
import { MAX_MCP_INBOUND_CLIENT_INVENTORY } from "../mcp-inbound-client-attempts";
import { organizations as d1Organizations } from "../../schema/organizations";
import { organizationMembers as d1OrganizationMembers } from "../../schema/organization-members";
import {
	grantKeyCondition,
	grantLiveCondition,
	type McpConsentSelectionKey,
} from "./grant-conditions";

/** Active grants kept per user, server and client before Connect warns. */
export const MAX_MCP_CONSENT_GRANTS_PER_CLIENT = 20;

/** The grant's selected tenant ids (a JSON string array) include one tenant. */
function selectsTenant(
	db: object,
	column: SQLWrapper,
	descopeTenantId: string,
) {
	return coreStore(db) === "postgres"
		? sql`${column} @> jsonb_build_array(${descopeTenantId}::text)`
		: sql`EXISTS (SELECT 1 FROM json_each(${column}) WHERE json_each.value = ${descopeTenantId})`;
}

/** Remove one installation and its unactivated candidate. */
export async function revokeMcpConsentGrant(
	db: DbQueryClient,
	key: McpConsentSelectionKey & { revision: string },
) {
	const mcpConsentGrants = coreTable(db, d1McpConsentGrants);
	const mcpConsentSelections = coreTable(db, d1McpConsentSelections);
	const mcpConsentPending = coreTable(db, d1McpConsentPending);
	await db.batch([
		db
			.update(mcpConsentSelections)
			.set({
				status: "revoked",
				selectedTenantIds: [],
				approvedScopes: [],
				updatedAt: new Date().toISOString(),
			})
			.where(
				and(
					eq(mcpConsentSelections.descopeUserId, key.descopeUserId),
					eq(mcpConsentSelections.mcpServerId, key.mcpServerId),
					eq(mcpConsentSelections.clientId, key.clientId),
					eq(mcpConsentSelections.revision, key.revision),
				),
			),
		db
			.delete(mcpConsentGrants)
			.where(
				and(
					grantKeyCondition(db, key),
					eq(mcpConsentGrants.revision, key.revision),
				),
			),
		db
			.delete(mcpConsentPending)
			.where(
				and(
					eq(mcpConsentPending.descopeUserId, key.descopeUserId),
					eq(mcpConsentPending.mcpServerId, key.mcpServerId),
					eq(mcpConsentPending.clientId, key.clientId),
					eq(mcpConsentPending.revision, key.revision),
				),
			),
	]);
}

export interface McpConsentGrantResult {
	appId: string;
	revision: string;
	clientName: string | null;
	device: string | null;
	selectedTenantIds: string[];
	approvedScopes: string[];
	selectedTools: string[] | null;
}

/** The explicit, unexpired grant for one signed revision. */
export async function getMcpConsentGrant(
	db: DbQueryClient,
	key: McpConsentSelectionKey & { revision: string },
): Promise<McpConsentGrantResult | null> {
	const [row] = await buildMcpConsentGrantStatement(db, key);
	return row ?? null;
}

export function buildMcpConsentGrantStatement(
	db: DbQueryClient,
	key: McpConsentSelectionKey & { revision: string },
) {
	const mcpConsentGrants = coreTable(db, d1McpConsentGrants);
	return db
		.select({
			appId: sql`${mcpConsentGrants.appId}`
				.mapWith(mcpConsentGrants.appId)
				.as("grant_app_id"),
			revision: sql`${mcpConsentGrants.revision}`
				.mapWith(mcpConsentGrants.revision)
				.as("grant_revision"),
			clientName: sql`${mcpConsentGrants.clientName}`
				.mapWith(mcpConsentGrants.clientName)
				.as("grant_client_name"),
			device: sql`${mcpConsentGrants.device}`
				.mapWith(mcpConsentGrants.device)
				.as("grant_device"),
			selectedTenantIds: sql`${mcpConsentGrants.selectedTenantIds}`
				.mapWith(mcpConsentGrants.selectedTenantIds)
				.as("grant_selected_tenant_ids"),
			approvedScopes: sql`${mcpConsentGrants.approvedScopes}`
				.mapWith(mcpConsentGrants.approvedScopes)
				.as("grant_approved_scopes"),
			selectedTools: sql`${mcpConsentGrants.selectedTools}`
				.mapWith(mcpConsentGrants.selectedTools)
				.as("grant_selected_tools"),
		})
		.from(mcpConsentGrants)
		.where(
			and(
				grantKeyCondition(db, key),
				eq(mcpConsentGrants.revision, key.revision),
				grantLiveCondition(db),
			),
		)
		.limit(1);
}

/** Recheck revocation, folding an overdue usage stamp into that same statement. */
export async function finalizeMcpConsentGrant(
	db: DbQueryClient,
	key: McpConsentSelectionKey & { revision: string },
	touchDue: boolean,
): Promise<McpConsentGrantResult | null> {
	if (!touchDue) return getMcpConsentGrant(db, key);
	const mcpConsentGrants = coreTable(db, d1McpConsentGrants);
	const [row] = await db
		.update(mcpConsentGrants)
		.set({ lastUsedAt: new Date().toISOString() })
		.where(
			and(
				grantKeyCondition(db, key),
				eq(mcpConsentGrants.revision, key.revision),
				grantLiveCondition(db),
			),
		)
		.returning({
			appId: mcpConsentGrants.appId,
			revision: mcpConsentGrants.revision,
			clientName: mcpConsentGrants.clientName,
			device: mcpConsentGrants.device,
			selectedTenantIds: mcpConsentGrants.selectedTenantIds,
			approvedScopes: mcpConsentGrants.approvedScopes,
			selectedTools: mcpConsentGrants.selectedTools,
		});
	return row ?? null;
}

/** Active grants for one key, newest first. */
export async function listMcpConsentGrants(
	db: DbQueryClient,
	key: McpConsentSelectionKey,
): Promise<McpConsentGrantRow[]> {
	const mcpConsentGrants = coreTable(db, d1McpConsentGrants);
	return db
		.select()
		.from(mcpConsentGrants)
		.where(and(grantKeyCondition(db, key), grantLiveCondition(db)))
		.orderBy(desc(mcpConsentGrants.createdAt), desc(mcpConsentGrants.revision));
}

/**
 * Whether a live sign-in or an unexpired staged consent of one person still
 * uses this provider inbound app, on any resource or client.
 */
export async function isMcpConsentAppInUse(
	db: DbQueryClient,
	key: { descopeUserId: string; appId: string },
): Promise<boolean> {
	const mcpConsentGrants = coreTable(db, d1McpConsentGrants);
	const mcpConsentPending = coreTable(db, d1McpConsentPending);
	const [grants, pending] = await db.batch([
		db
			.select({ grantRevision: mcpConsentGrants.revision })
			.from(mcpConsentGrants)
			.where(
				and(
					eq(mcpConsentGrants.descopeUserId, key.descopeUserId),
					eq(mcpConsentGrants.appId, key.appId),
					grantLiveCondition(db),
				),
			)
			.limit(1),
		db
			.select({ pendingRevision: mcpConsentPending.revision })
			.from(mcpConsentPending)
			.where(
				and(
					eq(mcpConsentPending.descopeUserId, key.descopeUserId),
					eq(mcpConsentPending.appId, key.appId),
					gt(mcpConsentPending.expiresAt, new Date().toISOString()),
				),
			)
			.limit(1),
	]);
	return grants.length > 0 || pending.length > 0;
}

/** Every live sign-in one person holds, newest first. */
export async function listMcpConsentSignIns(
	db: DbQueryClient,
	descopeUserId: string,
	input: { limit: number; offset: number },
) {
	const mcpConsentGrants = coreTable(db, d1McpConsentGrants);
	return db
		.select()
		.from(mcpConsentGrants)
		.where(
			and(
				eq(mcpConsentGrants.descopeUserId, descopeUserId),
				grantLiveCondition(db),
			),
		)
		.orderBy(desc(mcpConsentGrants.createdAt), desc(mcpConsentGrants.revision))
		.limit(input.limit)
		.offset(input.offset);
}

/**
 * Live sign-ins that select one Descope tenant, with the holder's member
 * identity for the admin inventory. Bounded like the other inventories.
 */
export async function listMcpConsentSignInsForTenant(
	db: DbQueryClient,
	descopeTenantId: string,
	input: { limit: number; offset: number },
) {
	const grants = coreTable(db, d1McpConsentGrants);
	const organizations = coreTable(db, d1Organizations);
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	return db
		.select({
			descopeUserId: grants.descopeUserId,
			mcpServerId: grants.mcpServerId,
			clientId: grants.clientId,
			appId: grants.appId,
			revision: grants.revision,
			clientName: grants.clientName,
			device: grants.device,
			selectedTenantIds: grants.selectedTenantIds,
			approvedScopes: grants.approvedScopes,
			createdAt: grants.createdAt,
			lastUsedAt: grants.lastUsedAt,
			memberEmail: organizationMembers.email,
			memberName: organizationMembers.name,
		})
		.from(grants)
		.innerJoin(
			organizations,
			eq(organizations.descopeTenantId, descopeTenantId),
		)
		.leftJoin(
			organizationMembers,
			and(
				eq(organizationMembers.organizationId, organizations.id),
				eq(organizationMembers.descopeUserId, grants.descopeUserId),
			),
		)
		.where(
			and(
				selectsTenant(db, grants.selectedTenantIds, descopeTenantId),
				grantLiveCondition(db),
			),
		)
		.orderBy(desc(grants.createdAt), desc(grants.revision))
		.limit(input.limit)
		.offset(input.offset);
}

/**
 * Active Connect grants that select one organization's Descope tenant,
 * grouped per server and client: how many people hold one and the newest.
 */
export async function listMcpConsentGrantClientsForTenant(
	db: DbQueryClient,
	descopeTenantId: string,
) {
	const mcpConsentGrants = coreTable(db, d1McpConsentGrants);
	return db
		.select({
			mcpServerId: mcpConsentGrants.mcpServerId,
			clientId: mcpConsentGrants.clientId,
			people:
				sql<number>`COUNT(DISTINCT ${mcpConsentGrants.descopeUserId})`.mapWith(
					Number,
				),
			lastGrantedAt: sql<string>`MAX(${mcpConsentGrants.createdAt})`,
		})
		.from(mcpConsentGrants)
		.where(
			and(
				selectsTenant(db, mcpConsentGrants.selectedTenantIds, descopeTenantId),
				grantLiveCondition(db),
			),
		)
		.groupBy(mcpConsentGrants.mcpServerId, mcpConsentGrants.clientId)
		.orderBy(desc(sql`MAX(${mcpConsentGrants.createdAt})`))
		.limit(MAX_MCP_INBOUND_CLIENT_INVENTORY);
}
