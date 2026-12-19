import { and, eq, sql, type SQLWrapper } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { coreTable } from "../../core-store/client";
import { anyIds, coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { apps as d1Apps } from "../../schema/apps";
import { organizations as d1Organizations } from "../../schema/organizations";
import { organizationMembers as d1OrganizationMembers } from "../../schema/organization-members";
import {
	mcpConsentGrants as d1McpConsentGrants,
	mcpConsentPending as d1McpConsentPending,
} from "../../schema/mcp-consent";
import { prefixedColumns } from "../../utils/select";
import {
	grantKeyCondition,
	grantLiveCondition,
	MCP_CONSENT_GRANT_TOUCH_INTERVAL_MS,
	type McpConsentSelectionKey,
} from "./grant-conditions";
import { buildMcpConsentGrantStatement } from "./grants";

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
