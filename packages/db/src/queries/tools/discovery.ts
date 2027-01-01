import type {
	ToolInvocationStatus,
	ToolMeta,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { apps } from "../../schema-pg/tables/access";
import { appTools } from "../../schema-pg/tables/apps";
import { pgTextArray } from "../../core-store/pg-sql";

/** Candidates only. The reviewer still verifies the enabled tool and route. */
export async function listWorkspaceStandingToolNames(
	db: DbClient,
	input: {
		organizationId: string;
		providerId: string;
		connectionInstanceId: string | null;
	},
) {
	const rows = await db
		.selectDistinct({ toolId: appTools.toolId })
		.from(appTools)
		.innerJoin(apps, eq(apps.id, appTools.appId))
		.where(
			and(
				eq(apps.organizationId, input.organizationId),
				eq(appTools.enabled, true),
				ne(apps.visibility, "disabled"),
				sql`${appTools.config} -> 'workspaceStandingAction' IS NOT NULL`,
				sql`${apps.metadata} #>> '{mcpConfig,connectionProviderId}' = ${input.providerId}`,
				sql`(${apps.metadata} #>> '{mcpConfig,connectionInstanceId}') IS NOT DISTINCT FROM ${input.connectionInstanceId}`,
				sql`${apps.metadata} #>> '{mcpConfig,connectionScope}' = 'tenant'`,
			),
		)
		.orderBy(asc(appTools.toolId))
		.limit(20);
	return rows.map(({ toolId }) => toolId);
}

/** Resolve an exact tool name within the resource's tenant and connection route.
 * Two matches are enough to refuse an ambiguous name without loading an inventory.
 */
export async function findWorkspaceConnectionTool(
	db: DbClient,
	input: {
		organizationId: string;
		toolName: string;
		providerId: string;
		connectionInstanceId: string | null;
		connectionScope: "user" | "tenant";
	},
) {
	// A missing instance denotes the organization's default account only.
	// Personal accounts must always be bound to an exact named instance.
	if (input.connectionInstanceId === null && input.connectionScope !== "tenant")
		return undefined;
	const rows = await db
		.select({ appId: appTools.appId, toolId: appTools.toolId })
		.from(appTools)
		.innerJoin(apps, eq(apps.id, appTools.appId))
		.where(
			and(
				eq(apps.organizationId, input.organizationId),
				eq(appTools.toolId, input.toolName),
				sql`${apps.metadata} #>> '{mcpConfig,connectionProviderId}' = ${input.providerId}`,
				sql`(${apps.metadata} #>> '{mcpConfig,connectionInstanceId}') IS NOT DISTINCT FROM ${input.connectionInstanceId}`,
				sql`${apps.metadata} #>> '{mcpConfig,connectionScope}' = ${input.connectionScope}`,
			),
		)
		.limit(2);
	return rows.length === 1 ? rows[0] : undefined;
}

/** Composer opt-in is stored in config; discovery grants no execution authority. */
export async function listComposerToolsForOrganization(
	db: DbClient,
	organizationId: string,
) {
	return db
		.select({
			appSlug: apps.slug,
			toolId: appTools.toolId,
			title: appTools.title,
			description: appTools.description,
		})
		.from(appTools)
		.innerJoin(apps, eq(apps.id, appTools.appId))
		.where(
			and(
				eq(apps.organizationId, organizationId),
				ne(apps.visibility, "disabled"),
				eq(appTools.enabled, true),
				ne(appTools.visibility, "private"),
				sql`${appTools.config} -> 'composer' = 'true'::jsonb`,
			),
		)
		.orderBy(asc(apps.slug), asc(appTools.toolId));
}

/** One tenant-scoped statement, including disabled tools required by skills. */
export async function listSetupToolsForOrganization(
	db: DbClient,
	organizationId: string,
) {
	return db
		.select({
			id: appTools.id,
			appId: appTools.appId,
			toolId: appTools.toolId,
			title: appTools.title,
			enabled: appTools.enabled,
			config: appTools.config,
		})
		.from(appTools)
		.innerJoin(apps, eq(apps.id, appTools.appId))
		.where(eq(apps.organizationId, organizationId))
		.orderBy(asc(appTools.id));
}

export interface ToolInvocationLabelRow {
	toolId: string;
	invocationStatus: ToolInvocationStatus | null;
}

/**
 * The tenant's own words for each of its enabled tools.
 *
 * `invocation_status` already exists for exactly this: an `invoking` /
 * `invoked` pair a tenant authors per tool. The embedded widget reads it
 * because it must never print a callable, and a label nobody authored has no
 * safe machine-generated substitute.
 */
export async function listToolInvocationLabelsForOrganization(
	db: DbClient,
	organizationId: string,
): Promise<ToolInvocationLabelRow[]> {
	return db
		.select({
			toolId: appTools.toolId,
			invocationStatus: appTools.invocationStatus,
		})
		.from(appTools)
		.innerJoin(apps, eq(apps.id, appTools.appId))
		.where(
			and(
				eq(apps.organizationId, organizationId),
				// The branding response is PUBLIC and unauthenticated. An app with
				// visibility "disabled" is documented as hidden from every MCP agent
				// (admin-only); its tool ids must not leak through a customer widget.
				ne(apps.visibility, "disabled"),
				eq(appTools.enabled, true),
				sql`${appTools.invocationStatus} IS NOT NULL`,
			),
		)
		.orderBy(asc(appTools.toolId));
}

export interface ConnectionToolPolicyRow {
	appId: string;
	toolId: string;
	title: string;
	meta: ToolMeta | null;
	authType: string | null;
	connectionId: string | null;
	connectionScope: string | null;
	connectionInstanceId: string | null;
}

/** Narrow bulk projection for connection-provider references and capability copy. */
export async function listConnectionToolPoliciesByAppIds(
	db: DbClient,
	appIds: string[],
): Promise<ConnectionToolPolicyRow[]> {
	const ids = [...new Set(appIds.filter(Boolean))];
	if (!ids.length) return [];
	return db
		.select({
			appId: appTools.appId,
			toolId: appTools.toolId,
			title: appTools.title,
			meta: appTools.meta,
			authType: sql<string | null>`${appTools.config} #>> '{auth,type}'`.as(
				"auth_type",
			),
			connectionId: sql<
				string | null
			>`${appTools.config} #>> '{auth,connectionId}'`.as("connection_id"),
			connectionScope: sql<string | null>`coalesce(
				${appTools.config} #>> '{auth,credentialScope}',
				${appTools.config} #>> '{auth,scope}'
			)`.as("connection_scope"),
			connectionInstanceId: sql<
				string | null
			>`${appTools.config} #>> '{auth,connectionInstanceId}'`.as(
				"connection_instance_id",
			),
		})
		.from(appTools)
		.where(
			and(
				sql`${appTools.appId} = ANY(${pgTextArray(ids)}::text[])`,
				eq(appTools.enabled, true),
			),
		);
}
