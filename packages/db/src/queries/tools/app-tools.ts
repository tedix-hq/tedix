import { withDerivedToolOperationalRiskPolicy } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { EMPTY_TOOL_INPUT_SCHEMA } from "@tedix/api-contract/schemas/tools";
import { toolClassDeclarationGap } from "@tedix/api-contract/utils/tool-declared-class";
import { and, asc, count, eq, isNotNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { anyIds, containsText, jsonRead } from "../../core-store/dialect";
import { apps as schemaApps } from "../../schema/apps";
import type { AppTool, NewAppTool } from "../../schema/tools";
import { appTools as schemaAppTools } from "../../schema/tools";
import { batchNonEmpty } from "../../utils/batch";
import { prefixedColumns } from "../../utils/select";

/**
 * Get all tools for an app
 * Ordered by sortOrder (ascending) for consistent display
 */
export async function getToolsByAppId(
	db: DbClient,
	appId: string,
): Promise<AppTool[]> {
	const appTools = coreTable(db, schemaAppTools);
	return db
		.select()
		.from(appTools)
		.where(eq(appTools.appId, appId))
		.orderBy(asc(appTools.sortOrder), asc(appTools.createdAt));
}

export async function listToolTypesByAppAndIds(
	db: DbClient,
	appId: string,
	toolIds: readonly string[],
) {
	if (toolIds.length === 0) return [];
	const appTools = coreTable(db, schemaAppTools);
	return db
		.select({ id: appTools.id, toolTypeId: appTools.toolTypeId })
		.from(appTools)
		.where(and(eq(appTools.appId, appId), anyIds(db, appTools.id, toolIds)));
}

/**
 * Held upstream changes for one app, ordered by tool name. `limit` bounds a
 * display read; the approval writer omits it because its card covers them all.
 */
export async function listPendingToolReviewsForApp(
	db: DbClient,
	appId: string,
	options: { limit?: number } = {},
) {
	const appTools = coreTable(db, schemaAppTools);
	const query = db
		.select({
			rowId: appTools.id,
			toolId: appTools.toolId,
			// A held change is reviewed by the hash of its new definition.
			schemaSourceHash: sql<
				string | null
			>`coalesce(${jsonRead(db, appTools.reviewPending, ["schemaSourceHash"])}, ${appTools.schemaSourceHash})`,
			diff: appTools.reviewDiff,
			reviewBatchId: appTools.reviewBatchId,
		})
		.from(appTools)
		.where(
			and(
				eq(appTools.appId, appId),
				eq(appTools.reviewState, "pending"),
				isNotNull(appTools.schemaSourceHash),
				isNotNull(appTools.reviewDiff),
				isNotNull(appTools.reviewBatchId),
			),
		)
		.orderBy(asc(appTools.toolId));
	return options.limit === undefined ? query : query.limit(options.limit);
}

export interface ListToolsPageOptions {
	limit: number;
	offset: number;
	query?: string;
}

export interface ListToolsPageResult {
	rows: AppTool[];
	total: number;
	inventoryTotal: number;
}

function toolSearchTerms(query: string | undefined): string[] {
	return [
		...new Set(
			(query ?? "")
				.slice(0, 200)
				.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
				.toLowerCase()
				.replace(/[_\-\s]+/g, " ")
				.trim()
				.split(" ")
				.filter(Boolean),
		),
	];
}

/**
 * Read one bounded app-tool page plus exact filtered and unfiltered counts.
 *
 * Normalized all-term `instr(...)` matching keeps `%` literal instead of
 * silently making it a SQL wildcard, while spaces, snake_case, and kebab-case
 * remain mutually discoverable.
 * Count aliases are deliberately unique because this query may be composed in
 * a real D1 batch, whose object rows collapse duplicate output names.
 */
export async function listToolsPage(
	db: DbClient,
	appId: string,
	options: ListToolsPageOptions,
): Promise<ListToolsPageResult> {
	const appTools = coreTable(db, schemaAppTools);
	const terms = toolSearchTerms(options.query);
	const searchable = sql`lower(replace(replace(${appTools.toolId} || ' ' || ${appTools.title} || ' ' || coalesce(${appTools.description}, ''), '_', ' '), '-', ' '))`;
	const search =
		terms.length > 0
			? and(...terms.map((term) => containsText(db, searchable, term)))
			: undefined;
	const filteredWhere = search
		? and(eq(appTools.appId, appId), search)
		: eq(appTools.appId, appId);

	const counts = await db
		.select({
			inventoryTotal: count(appTools.id),
			matchedTotal: sql<number>`sum(case when ${search ?? sql`true`} then 1 else 0 end)`,
		})
		.from(appTools)
		.where(eq(appTools.appId, appId));
	const rows = await db
		.select()
		.from(appTools)
		.where(filteredWhere)
		.orderBy(asc(appTools.sortOrder), asc(appTools.createdAt), asc(appTools.id))
		.limit(options.limit)
		.offset(options.offset);

	return {
		rows,
		total: Number(counts[0]?.matchedTotal ?? 0),
		inventoryTotal: Number(counts[0]?.inventoryTotal ?? 0),
	};
}

export type ToolScopePreviewResult = Pick<
	AppTool,
	| "id"
	| "appId"
	| "toolId"
	| "toolTypeId"
	| "annotations"
	| "writeCapability"
	| "authRequired"
	| "visibility"
	| "config"
	| "enabled"
>;

function scopePreviewColumns(db: DbClient) {
	const appTools = coreTable(db, schemaAppTools);
	return {
		id: appTools.id,
		appId: appTools.appId,
		toolId: appTools.toolId,
		toolTypeId: appTools.toolTypeId,
		annotations: appTools.annotations,
		writeCapability: appTools.writeCapability,
		authRequired: appTools.authRequired,
		visibility: appTools.visibility,
		config: appTools.config,
		enabled: appTools.enabled,
	};
}

/**
 * Read only the authorization fields used by MCP scope preview.
 *
 * A full app_tools row includes input/output schemas and execution config. The
 * Tedix app currently has hundreds of tools, so selecting those unused columns
 * can exceed D1's response boundary before the preview evaluates one scope.
 */
export async function listToolsForScopePreviewByAppIds(
	db: DbClient,
	appIds: string[],
): Promise<ToolScopePreviewResult[]> {
	const appTools = coreTable(db, schemaAppTools);
	const ids = [...new Set(appIds.filter(Boolean))];
	if (!ids.length) return [];
	return db
		.select(scopePreviewColumns(db))
		.from(appTools)
		.where(anyIds(db, appTools.appId, ids))
		.orderBy(asc(appTools.sortOrder), asc(appTools.createdAt));
}

/**
 * Get a single tool by ID
 */
export async function getToolById(
	db: DbClient,
	toolId: string,
): Promise<AppTool | undefined> {
	return db.query.appTools.findFirst({ where: { id: toolId } });
}

/**
 * Get a tool by app ID and tool ID (the logical tool identifier, not the PK)
 */
export async function getToolByAppAndToolId(
	db: DbClient,
	appId: string,
	toolId: string,
): Promise<AppTool | undefined> {
	return db.query.appTools.findFirst({ where: { appId, toolId } });
}

/**
 * Get a tool by primary key only when its parent app belongs to the requested
 * organization. The parent join is the tenant boundary because app_tools has
 * no organization_id column of its own.
 */
export async function getToolByIdForOrganization(
	db: DbClient,
	input: { organizationId: string; toolId: string },
): Promise<AppTool | undefined> {
	const apps = coreTable(db, schemaApps);
	const appTools = coreTable(db, schemaAppTools);
	const [row] = await db
		.select(prefixedColumns(appTools, "tool"))
		.from(appTools)
		.innerJoin(apps, eq(appTools.appId, apps.id))
		.where(
			and(
				eq(apps.organizationId, input.organizationId),
				eq(appTools.id, input.toolId),
			),
		)
		.limit(1);
	return row;
}

/** Org-scoped logical tool lookup under a specific parent app. */
export async function getToolByAppAndToolIdForOrganization(
	db: DbClient,
	input: { organizationId: string; appId: string; toolId: string },
): Promise<AppTool | undefined> {
	const apps = coreTable(db, schemaApps);
	const appTools = coreTable(db, schemaAppTools);
	const [row] = await db
		.select(prefixedColumns(appTools, "tool"))
		.from(appTools)
		.innerJoin(apps, eq(appTools.appId, apps.id))
		.where(
			and(
				eq(apps.organizationId, input.organizationId),
				eq(appTools.appId, input.appId),
				eq(appTools.toolId, input.toolId),
			),
		)
		.limit(1);
	return row;
}

/**
 * Validate that tool configs don't contain plaintext secrets.
 * All API keys and tokens MUST be managed via Descope Token Vault (auth.type: "connection").
 * Rejects auth.type: "header" with a value that looks like a secret.
 */
function validateNoPlaintextSecrets(config: unknown): void {
	if (!config || typeof config !== "object") return;
	const c = config as Record<string, unknown>;
	const auth = c.auth as Record<string, unknown> | undefined;
	if (!auth) return;
	if (
		auth.type === "header" &&
		typeof auth.value === "string" &&
		auth.value.length > 0
	) {
		throw new Error(
			"Plaintext API keys in tool config are not allowed. " +
				"Use auth.type: 'connection' with a Descope Token Vault connectionId instead. " +
				"See: https://docs.descope.com/agentic-identity-hub/connections",
		);
	}
}

/**
 * Upsert a tool
 * Creates a new tool or updates existing by ID or by app+toolId unique constraint
 *
 * @param db - Database client
 * @param tool - Tool data (with or without ID)
 */

export async function upsertTool(
	db: DbClient,
	tool: Omit<NewAppTool, "id" | "layout" | "inputSchema"> & {
		id?: string;
		inputSchema?: NewAppTool["inputSchema"] | null;
	},
): Promise<AppTool> {
	const appTools = coreTable(db, schemaAppTools);
	// Enforce: no plaintext secrets in tool configs
	validateNoPlaintextSecrets(tool.config);

	const existingById = tool.id ? await getToolById(db, tool.id) : undefined;
	const existing =
		existingById ?? (await getToolByAppAndToolId(db, tool.appId, tool.toolId));
	const classified = {
		...tool,
		writeCapability:
			tool.writeCapability === undefined
				? existing?.writeCapability
				: tool.writeCapability,
		meta: tool.meta === undefined ? existing?.meta : tool.meta,
	};
	const gap = toolClassDeclarationGap(classified);
	if (gap) throw new Error(`Tool ${tool.toolId} ${gap}.`);

	const normalizedTool = {
		...classified,
		// Only the contract projection vouches for a contract hash. Any other
		// writer changes the row in ways the hash does not describe, so clearing
		// it makes the next projection revisit this row.
		contractHash: tool.contractHash ?? null,
		inputSchema: tool.inputSchema ?? EMPTY_TOOL_INPUT_SCHEMA,
		meta: withDerivedToolOperationalRiskPolicy({
			meta: classified.meta,
			config: tool.config,
			writeCapability: classified.writeCapability,
		}),
	};

	const now = new Date().toISOString();

	if (existing) {
		await db
			.update(appTools)
			.set({ ...normalizedTool, id: existing.id, updatedAt: now })
			.where(eq(appTools.id, existing.id));
		const updated = await getToolById(db, existing.id);
		if (!updated) throw new Error(`Failed to update tool: ${existing.id}`);
		return updated;
	}

	// Create new tool
	const id = normalizedTool.id || crypto.randomUUID();

	await db.insert(appTools).values({
		...normalizedTool,
		id,
		createdAt: now,
		updatedAt: now,
	});

	const created = await getToolById(db, id);
	if (!created) {
		throw new Error(`Failed to create tool: ${id}`);
	}
	return created;
}

/**
 * Delete a tool by ID
 *
 * @param db - Database client
 * @param toolId - Tool primary key ID to delete
 */
export async function deleteTool(db: DbClient, toolId: string): Promise<void> {
	const appTools = coreTable(db, schemaAppTools);
	await db.delete(appTools).where(eq(appTools.id, toolId));
}

/**
 * Toggle tool enabled status
 *
 * @param db - Database client
 * @param toolId - Tool primary key ID
 * @param enabled - New enabled status
 */
export async function toggleToolEnabled(
	db: DbClient,
	toolId: string,
	enabled: boolean,
): Promise<void> {
	const appTools = coreTable(db, schemaAppTools);
	const now = new Date().toISOString();

	await db
		.update(appTools)
		.set({
			enabled,
			updatedAt: now,
		})
		.where(eq(appTools.id, toolId));
}

/**
 * Bulk update tool sort orders
 * Useful for reordering tools via drag-and-drop UI
 *
 * @param db - Database client
 * @param updates - Array of { toolId, sortOrder } pairs
 */
export async function bulkUpdateToolSortOrders(
	db: DbClient,
	updates: Array<{ toolId: string; sortOrder: number }>,
): Promise<void> {
	const appTools = coreTable(db, schemaAppTools);
	if (updates.length === 0) return;

	const now = new Date().toISOString();
	const queries = updates.map(({ toolId, sortOrder }) =>
		db
			.update(appTools)
			.set({ sortOrder, updatedAt: now })
			.where(eq(appTools.id, toolId)),
	);
	await db.batch(batchNonEmpty(queries));
}
