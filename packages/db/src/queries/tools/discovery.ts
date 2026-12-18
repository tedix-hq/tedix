import type {
	ToolInvocationStatus,
	ToolMeta,
} from "@tedix/api-contract/schemas/tool-policy-metadata";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	anyIds,
	booleanValue,
	jsonRead,
	jsonType,
} from "../../core-store/dialect";
import { apps as schemaApps } from "../../schema/apps";
import { appTools as schemaAppTools } from "../../schema/tools";

/** Resolve an exact tool name within the resource's tenant and connection route.
 * Two matches are enough to refuse an ambiguous name without loading an inventory.
 */
export async function findWorkspaceConnectionTool(
	db: DbClient,
	input: {
		organizationId: string;
		toolName: string;
		providerId: string;
		connectionInstanceId: string;
		connectionScope: "user" | "tenant";
	},
) {
	const apps = coreTable(db, schemaApps);
	const appTools = coreTable(db, schemaAppTools);
	const rows = await db
		.select({ appId: appTools.appId, toolId: appTools.toolId })
		.from(appTools)
		.innerJoin(apps, eq(apps.id, appTools.appId))
		.where(
			and(
				eq(apps.organizationId, input.organizationId),
				eq(appTools.toolId, input.toolName),
				sql`${jsonRead(db, apps.metadata, ["mcpConfig", "connectionProviderId"])} = ${input.providerId}`,
				sql`${jsonRead(db, apps.metadata, ["mcpConfig", "connectionInstanceId"])} = ${input.connectionInstanceId}`,
				sql`${jsonRead(db, apps.metadata, ["mcpConfig", "connectionScope"])} = ${input.connectionScope}`,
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
	const apps = coreTable(db, schemaApps);
	const appTools = coreTable(db, schemaAppTools);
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
				sql`${jsonType(db, appTools.config, ["composer"])} = 'boolean'`,
				sql`${jsonRead(db, appTools.config, ["composer"], "boolean")} = ${booleanValue(db, true)}`,
			),
		)
		.orderBy(asc(apps.slug), asc(appTools.toolId));
}

/** One tenant-scoped statement, including disabled tools required by skills. */
export async function listSetupToolsForOrganization(
	db: DbClient,
	organizationId: string,
) {
	const apps = coreTable(db, schemaApps);
	const appTools = coreTable(db, schemaAppTools);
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
	const apps = coreTable(db, schemaApps);
	const appTools = coreTable(db, schemaAppTools);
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
	const appTools = coreTable(db, schemaAppTools);
	const ids = [...new Set(appIds.filter(Boolean))];
	if (!ids.length) return [];
	return db
		.select({
			appId: appTools.appId,
			toolId: appTools.toolId,
			title: appTools.title,
			meta: appTools.meta,
			authType: sql<
				string | null
			>`${jsonRead(db, appTools.config, ["auth", "type"])}`.as("auth_type"),
			connectionId: sql<
				string | null
			>`${jsonRead(db, appTools.config, ["auth", "connectionId"])}`.as(
				"connection_id",
			),
			connectionScope: sql<string | null>`coalesce(
				${jsonRead(db, appTools.config, ["auth", "credentialScope"])},
				${jsonRead(db, appTools.config, ["auth", "scope"])}
			)`.as("connection_scope"),
			connectionInstanceId: sql<
				string | null
			>`${jsonRead(db, appTools.config, ["auth", "connectionInstanceId"])}`.as(
				"connection_instance_id",
			),
		})
		.from(appTools)
		.where(and(anyIds(db, appTools.appId, ids), eq(appTools.enabled, true)));
}
