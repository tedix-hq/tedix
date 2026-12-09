import {
	and,
	asc,
	desc,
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
import {
	anyIds,
	booleanValue,
	coreStore,
	jsonParameter,
} from "../core-store/dialect";
import { prefixedColumns } from "../utils/select";
import type { DbQueryClient } from "../query-client";
import { apps as d1Apps } from "../schema/apps";
import { organizations as d1Organizations } from "../schema/organizations";
import { organizationMembers as d1OrganizationMembers } from "../schema/organization-members";
import {
	mcpConsentGrants as d1McpConsentGrants,
	mcpConsentSelections as d1McpConsentSelections,
	mcpConsentPending as d1McpConsentPending,
	mcpInboundClientAttempts as d1McpInboundClientAttempts,
	type McpConsentGrantRow,
	type McpInboundClientAttemptRow,
	type NewMcpConsentPendingRow,
	type McpConsentSelectionRow,
} from "../schema/mcp-consent";

export interface McpConsentSelectionKey {
	descopeUserId: string;
	mcpServerId: string;
	clientId: string;
}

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
 * Sign-ins unused this long expire. Replaces the old silent per-client cap:
 * an active sign-in refreshes `last_used_at`, so only abandoned ones lapse.
 */
export const MCP_CONSENT_GRANT_IDLE_TTL_MS = 90 * 24 * 60 * 60 * 1000;

/** `last_used_at` is refreshed at most this often; writes stay off the hot path. */
export const MCP_CONSENT_GRANT_TOUCH_INTERVAL_MS = 60 * 60 * 1000;

/** Active grants kept per user, server and client before Connect warns. */
export const MAX_MCP_CONSENT_GRANTS_PER_CLIENT = 20;

function grantIdleCutoff(nowMs = Date.now()) {
	// SQLite CURRENT_TIMESTAMP rows and ISO strings both parse through
	// datetime(); the bound is emitted in the normalized comparison format.
	return new Date(nowMs - MCP_CONSENT_GRANT_IDLE_TTL_MS)
		.toISOString()
		.replace("T", " ")
		.slice(0, 19);
}

function grantIdleCondition(db: object) {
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
function grantLiveCondition(db: object) {
	return sql`NOT (${grantIdleCondition(db)})`;
}

function grantKeyCondition(db: object, key: McpConsentSelectionKey) {
	const mcpConsentGrants = coreTable(db, d1McpConsentGrants);
	return and(
		eq(mcpConsentGrants.descopeUserId, key.descopeUserId),
		eq(mcpConsentGrants.mcpServerId, key.mcpServerId),
		eq(mcpConsentGrants.clientId, key.clientId),
	);
}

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

// These fragments must stay textually identical to the idx_app_mcp_audience
// and idx_app_mcp_descope_resource index expressions on apps so SQLite
// resolves them through the indexes instead of scanning every app row.
interface AppAudienceColumns {
	metadata: SQLWrapper;
	customMcpDomain: SQLWrapper;
	slug: SQLWrapper;
}

// The Postgres forms match idx_app_mcp_audience / idx_app_mcp_descope_resource
// in schema-pg/core.ts; metadata is jsonb there, so it needs no validity guard.
function appAudience(db: object, app: AppAudienceColumns) {
	if (coreStore(db) === "postgres")
		return sql`COALESCE(NULLIF(${app.metadata} #>> '{mcpConfig,expectedAudience}', ''), 'https://' || COALESCE(${app.customMcpDomain}, ${app.slug} || '.mcp.tedix.dev') || '/mcp')`;
	return sql`COALESCE(NULLIF(CASE WHEN json_valid(${app.metadata}) THEN json_extract(${app.metadata}, '$.mcpConfig.expectedAudience') END, ''), 'https://' || COALESCE(${app.customMcpDomain}, ${app.slug} || '.mcp.tedix.dev') || '/mcp')`;
}

function appDescopeResourceId(db: object, app: { metadata: SQLWrapper }) {
	if (coreStore(db) === "postgres")
		return sql`(${app.metadata} #>> '{mcpConfig,descopeResourceId}')`;
	return sql`CASE WHEN json_valid(${app.metadata}) THEN json_extract(${app.metadata}, '$.mcpConfig.descopeResourceId') END`;
}

/** The resource row's own `mcpConfig.multiOrgConsent === true` check, in SQL. */
function appMultiOrgConsent(db: object, app: { metadata: SQLWrapper }) {
	if (coreStore(db) === "postgres")
		return sql`${app.metadata} #> '{mcpConfig,multiOrgConsent}' = 'true'::jsonb`;
	return sql`json_type(${app.metadata}, '$.mcpConfig.multiOrgConsent') = 'true'`;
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

function buildMcpConsentGrantStatement(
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

/** One primary snapshot; none of this authorization state is kept between calls. */
export async function getMcpConsentVerificationState(
	db: DbQueryClient,
	input: McpConsentSelectionKey & {
		revision: string;
		selectedTenantIds: string[];
		/**
		 * Load memberships only for selected organizations matching this
		 * organization ID, tenant ID or gateway slug. The grant and selection
		 * checks still use the full `selectedTenantIds`.
		 */
		targetOrganization?: string;
	},
) {
	const apps = coreTable(db, d1Apps);
	const organizations = coreTable(db, d1Organizations);
	const organizationMembers = coreTable(db, d1OrganizationMembers);
	const mcpConsentGrants = coreTable(db, d1McpConsentGrants);
	const grant = buildMcpConsentGrantStatement(db, input).as("active_grant");
	const memberOrg = alias(organizations, "member_org");
	const gateway = alias(apps, "gateway");
	const owner = alias(apps, "audience_owner");
	const targetGateway = alias(apps, "target_gateway");
	const target = input.targetOrganization;
	const isMultiOrg = appMultiOrgConsent(db, apps);
	const isPostgres = coreStore(db) === "postgres";
	const unifiedSlug = isPostgres
		? sql`right(${gateway.slug}, 8) = '-unified'`
		: sql`substr(${gateway.slug}, -8) = '-unified'`;
	const gatewayEligibility = isPostgres
		? sql`${gateway.metadata} #>> '{mcpConfig,authMode}' = 'authenticated'
			AND ${gateway.metadata} #> '{mcpConfig,codeMode}' = 'true'::jsonb
			AND ((jsonb_typeof(${gateway.metadata} #> '{mcpConfig,aggregateApps}') = 'array'
					AND ${gateway.metadata} #> '{mcpConfig,aggregateApps}' <> '[]'::jsonb)
				OR (jsonb_typeof(${gateway.metadata} #> '{mcpConfig,aggregateTedis}') = 'array'
					AND ${gateway.metadata} #> '{mcpConfig,aggregateTedis}' <> '[]'::jsonb)
				OR ${unifiedSlug})`
		: sql`json_extract(${gateway.metadata}, '$.mcpConfig.authMode') = 'authenticated'
			AND json_type(${gateway.metadata}, '$.mcpConfig.codeMode') = 'true'
			AND (json_array_length(${gateway.metadata}, '$.mcpConfig.aggregateApps') > 0
				OR json_array_length(${gateway.metadata}, '$.mcpConfig.aggregateTedis') > 0
				OR ${unifiedSlug})`;
	const gatewaySlug = sql`(SELECT ${gateway.slug} FROM ${apps} AS "gateway"
		WHERE ${gateway.organizationId} = ${memberOrg.id} AND ${gatewayEligibility}
		ORDER BY (${unifiedSlug}) DESC LIMIT 1)`;
	// The indexed slug lookup finds candidates. Only the chosen gateway's
	// slug can match an alias, and ID targets still require a routable gateway.
	const targetCondition =
		target === undefined
			? sql`1 = 1`
			: sql`(CASE WHEN ${memberOrg.descopeTenantId} = ${target} OR ${memberOrg.id} = ${target}
				THEN CASE WHEN ${isMultiOrg} THEN ${gatewaySlug} IS NOT NULL ELSE true END
			WHEN ${isMultiOrg} THEN CASE WHEN ${memberOrg.id} IN (
				SELECT ${targetGateway.organizationId} FROM ${apps} AS "target_gateway"
				WHERE ${targetGateway.slug} IN (${target}, ${`${target}-unified`})
			) THEN ${gatewaySlug} IN (${target}, ${`${target}-unified`}) ELSE false END
			ELSE ${apps.slug} IN (${target}, ${`${target}-unified`}) END)`;
	type Membership = {
		organizationId: string;
		descopeTenantId: string;
		status: typeof d1OrganizationMembers.$inferSelect.status;
		inboundClientPolicyJson: string | null;
		// Grant evaluation reads member gateways only for a multiOrgConsent
		// resource, so the probe is gated on the resource row and stays null
		// (and the member-org apps scan skipped) for single-tenant reads.
		gatewaySlug: string | null;
	};
	const memberships = (
		isPostgres
			? // #>> yields SQL NULL for absent and JSON null, and unquoted text
				// for a string, like json_extract on D1.
				sql<string>`(SELECT COALESCE(json_agg(json_build_object(
		'organizationId', ${memberOrg.id}, 'descopeTenantId', ${memberOrg.descopeTenantId},
		'status', ${organizationMembers.status},
		'inboundClientPolicyJson', (${memberOrg.metadata} #>> '{mcpInboundClientPolicy}'),
		'gatewaySlug', (CASE WHEN ${isMultiOrg} THEN ${gatewaySlug} END)
	)), '[]'::json)::text FROM ${organizations} AS "member_org" INNER JOIN ${organizationMembers}
		ON ${organizationMembers.organizationId} = ${memberOrg.id}
		AND ${organizationMembers.descopeUserId} = ${input.descopeUserId}
		WHERE ${anyIds(db, memberOrg.descopeTenantId, input.selectedTenantIds)}
		AND ${memberOrg.metadata} #>> '{retiredAt}' IS NULL AND ${targetCondition})`
			: sql<string>`(SELECT json_group_array(json_object(
		'organizationId', ${memberOrg.id}, 'descopeTenantId', ${memberOrg.descopeTenantId},
		'status', ${organizationMembers.status},
		'inboundClientPolicyJson', (json_extract(${memberOrg.metadata}, '$.mcpInboundClientPolicy') || ''),
		'gatewaySlug', (CASE WHEN ${isMultiOrg} THEN ${gatewaySlug} END)
	)) FROM ${organizations} AS "member_org" INNER JOIN ${organizationMembers}
		ON ${organizationMembers.organizationId} = ${memberOrg.id}
		AND ${organizationMembers.descopeUserId} = ${input.descopeUserId}
		WHERE ${memberOrg.descopeTenantId} IN (SELECT value FROM json_each(${JSON.stringify(input.selectedTenantIds)}))
		AND json_extract(${memberOrg.metadata}, '$.retiredAt') IS NULL AND ${targetCondition})`
	).mapWith((value): Membership[] => JSON.parse(value));
	const pending = alias(coreTable(db, d1McpConsentPending), "pending_grant");
	const rows = await db
		.select({
			resource: {
				appId: apps.id,
				slug: apps.slug,
				organizationId: apps.organizationId,
				metadata: apps.metadata,
				descopeTenantId: organizations.descopeTenantId,
			},
			resourceUrl: appAudience(db, apps).as("resource_url"),
			resourceUrlOwners:
				sql<number>`(SELECT count(*) FROM ${apps} AS "audience_owner" INNER JOIN ${organizations} AS "owner_org" ON "owner_org"."id" = ${owner.organizationId} WHERE ${appAudience(db, owner)} = ${appAudience(db, apps)})`
					.mapWith(Number)
					.as("resource_url_owners"),
			current: {
				appId: grant.appId,
				revision: grant.revision,
				clientName: grant.clientName,
				device: grant.device,
				selectedTenantIds: grant.selectedTenantIds,
				approvedScopes: grant.approvedScopes,
				selectedTools: grant.selectedTools,
			},
			pending: prefixedColumns(pending, "pending"),
			memberships: memberships.as("memberships"),
			touchDue:
				sql<boolean>`EXISTS (SELECT 1 FROM ${mcpConsentGrants} WHERE ${grantKeyCondition(db, input)} AND ${mcpConsentGrants.revision} = ${input.revision} AND ${grantLiveCondition(db)} AND (${mcpConsentGrants.lastUsedAt} IS NULL OR ${mcpConsentGrants.lastUsedAt} < ${new Date(Date.now() - MCP_CONSENT_GRANT_TOUCH_INTERVAL_MS).toISOString()}))`
					.mapWith(Boolean)
					.as("touch_due"),
		})
		.from(apps)
		.innerJoin(organizations, eq(organizations.id, apps.organizationId))
		.leftJoin(grant, sql`1 = 1`)
		.leftJoin(
			pending,
			and(
				eq(pending.descopeUserId, input.descopeUserId),
				eq(pending.mcpServerId, input.mcpServerId),
				eq(pending.clientId, input.clientId),
				eq(pending.revision, input.revision),
			),
		)
		.where(sql`${appDescopeResourceId(db, apps)} = ${input.mcpServerId}`)
		.limit(2);
	if (rows.length !== 1) return null;
	const row = rows[0]!;
	return {
		...row,
		current: row.current?.revision ? row.current : null,
		pending: row.pending?.revision ? row.pending : null,
		resourceOwner: {
			resourceUrl: String(row.resourceUrl),
			resourceUrlOwners: row.resourceUrlOwners,
		},
		gateways: new Map(
			row.memberships.flatMap((member) =>
				member.gatewaySlug
					? ([
							[
								member.organizationId,
								{ slug: member.gatewaySlug, customMcpDomain: null },
							],
						] as const)
					: [],
			),
		),
	};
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

/** Sign-ins unused past the idle TTL no longer count toward the cap warning. */
export async function countLiveMcpConsentGrants(
	db: DbQueryClient,
	key: McpConsentSelectionKey,
): Promise<number> {
	const mcpConsentGrants = coreTable(db, d1McpConsentGrants);
	const [row] = await db
		.select({ count: sql<number>`COUNT(*)` })
		.from(mcpConsentGrants)
		.where(and(grantKeyCondition(db, key), grantLiveCondition(db)));
	return Number(row?.count ?? 0);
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

/** Resolve one configured MCP resource and its owning organization. Ambiguity denies access. */
export async function getMcpConsentResource(
	db: DbQueryClient,
	resource: { mcpServerId: string } | { resourceUrl: string },
) {
	const apps = coreTable(db, d1Apps);
	const organizations = coreTable(db, d1Organizations);
	const rows = await db
		.select({
			appId: apps.id,
			slug: apps.slug,
			organizationId: apps.organizationId,
			metadata: apps.metadata,
			descopeTenantId: organizations.descopeTenantId,
		})
		.from(apps)
		.innerJoin(organizations, eq(apps.organizationId, organizations.id))
		.where(
			"mcpServerId" in resource
				? sql`${appDescopeResourceId(db, apps)} = ${resource.mcpServerId}`
				: sql`${appAudience(db, apps)} = ${resource.resourceUrl}`,
		)
		.limit(2);
	return rows.length === 1 ? rows[0]! : null;
}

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
	const [rows] = await db.batch([promote, grant, expire]);
	return rows.length === 1;
}

/** Rows an admin inventory returns at most, newest first. */
export const MAX_MCP_INBOUND_CLIENT_INVENTORY = 200;

export interface RecordMcpInboundClientAttemptParams {
	organizationId: string;
	mcpServerId: string;
	clientId: string;
	clientName: string | null;
	stage: McpInboundClientAttemptRow["lastStage"];
	mode: McpInboundClientAttemptRow["lastMode"];
	listed: boolean;
	allowed: boolean;
	at: string;
	/** A repeat inside this window only refreshes nothing: retries cost no row writes. */
	minIntervalSeconds: number;
}

/**
 * Upsert the latest decision for one organization, server and client. A repeat
 * of the same decision inside the interval writes no row; a changed decision
 * always does. A recorded client name survives a later grant check that has none.
 */
export async function recordMcpInboundClientAttempt(
	db: DbQueryClient,
	input: RecordMcpInboundClientAttemptParams,
) {
	const mcpInboundClientAttempts = coreTable(db, d1McpInboundClientAttempts);
	const denied = input.allowed ? 0 : 1;
	const since = new Date(
		Date.parse(input.at) - input.minIntervalSeconds * 1000,
	).toISOString();
	await db
		.insert(mcpInboundClientAttempts)
		.values({
			organizationId: input.organizationId,
			mcpServerId: input.mcpServerId,
			clientId: input.clientId,
			clientName: input.clientName,
			lastStage: input.stage,
			lastMode: input.mode,
			lastListed: input.listed,
			lastAllowed: input.allowed,
			attemptCount: 1,
			deniedCount: denied,
			firstSeenAt: input.at,
			lastSeenAt: input.at,
		})
		.onConflictDoUpdate({
			target: [
				mcpInboundClientAttempts.organizationId,
				mcpInboundClientAttempts.mcpServerId,
				mcpInboundClientAttempts.clientId,
			],
			set: {
				clientName: sql`COALESCE(excluded.client_name, ${mcpInboundClientAttempts.clientName})`,
				lastStage: input.stage,
				lastMode: input.mode,
				lastListed: input.listed,
				lastAllowed: input.allowed,
				attemptCount: sql`${mcpInboundClientAttempts.attemptCount} + 1`,
				deniedCount: sql`${mcpInboundClientAttempts.deniedCount} + ${denied}`,
				lastSeenAt: input.at,
			},
			setWhere: sql`${mcpInboundClientAttempts.lastSeenAt} < ${since} OR ${mcpInboundClientAttempts.lastStage} <> ${input.stage} OR ${mcpInboundClientAttempts.lastMode} <> ${input.mode} OR ${mcpInboundClientAttempts.lastListed} <> ${booleanValue(db, input.listed)} OR ${mcpInboundClientAttempts.lastAllowed} <> ${booleanValue(db, input.allowed)}`,
		});
}

/** One organization's recorded decisions, newest first. */
export async function listMcpInboundClientAttempts(
	db: DbQueryClient,
	organizationId: string,
): Promise<McpInboundClientAttemptRow[]> {
	const mcpInboundClientAttempts = coreTable(db, d1McpInboundClientAttempts);
	return db
		.select()
		.from(mcpInboundClientAttempts)
		.where(eq(mcpInboundClientAttempts.organizationId, organizationId))
		.orderBy(desc(mcpInboundClientAttempts.lastSeenAt))
		.limit(MAX_MCP_INBOUND_CLIENT_INVENTORY);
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
