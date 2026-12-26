import {
	bulkUpdateToolSortOrders,
	deleteTool,
	getToolById,
	listToolTypesByAppAndIds,
	toggleToolEnabled,
	upsertTool,
} from "@tedix/db/queries/tools/app-tools";
import { createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import {
	mapToolToSchema,
	requireAppContext,
	requireToolForApp,
} from "./app-tool-mapping";
import { authedAppToolsOs } from "./app-tool-procedures";
import { simulateAdapterScope } from "./app-tool-scopes";
import {
	normalizeAppToolCreate,
	normalizeAppToolUpdate,
	publishToolInventoryEventsSoon,
	requireValidAppToolConfig,
	validateAppToolConfig,
} from "./app-tool-write-helpers";

/**
 * Create a new tool
 * POST /apps/{appId}/tools
 */
export const createAppTool = authedAppToolsOs.create
	.use(AUTHZ.toolsWrite)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId, ...toolData } = input;

		const { orgId, app } = await requireAppContext(db, context, appId);
		const validation = await validateAppToolConfig(db, appId, toolData, {
			toolId: toolData.toolId,
			operation: "create",
		});
		requireValidAppToolConfig(validation);
		if (validation.warnings.length > 0) {
			console.warn(
				`[app-tools.create] ${appId}/${toolData.toolId}: ${validation.warnings
					.map((warning) => `${warning.path}: ${warning.message}`)
					.join("; ")}`,
			);
		}

		const { writeCapability, meta, config } = await normalizeAppToolCreate(
			db,
			appId,
			toolData,
		);

		const tool = await upsertTool(db, {
			appId,
			toolId: toolData.toolId,
			toolTypeId: toolData.toolTypeId,
			title: toolData.title,
			description: toolData.description,
			inputSchema: toolData.inputSchema,
			outputSchema: toolData.outputSchema,
			adapterScope: toolData.adapterScope,
			resultStrategy: toolData.resultStrategy,
			outputTemplate: toolData.outputTemplate,
			widgetRoute: toolData.widgetRoute,
			widgetKey: toolData.widgetKey,
			widgetAccessible: toolData.widgetAccessible,
			authRequired: toolData.authRequired,
			visibility: toolData.visibility,
			icons: toolData.icons,
			executionTaskSupport: toolData.executionTaskSupport,
			annotations: toolData.annotations,
			writeCapability,
			actionType: toolData.actionType,
			sensitiveData: toolData.sensitiveData,
			publicEgress: toolData.publicEgress,
			meta,
			invocationStatus: toolData.invocationStatus,
			fileParams: toolData.fileParams,
			widgetDescription: toolData.widgetDescription,
			widgetPrefersBorder: toolData.widgetPrefersBorder,
			widgetDomain: toolData.widgetDomain,
			config,
			schemaDialect: toolData.schemaDialect,
			schemaSource: toolData.schemaSource,
			schemaSourceRef: toolData.schemaSourceRef,
			schemaSourceHash: toolData.schemaSourceHash,
			schemaSyncedAt: toolData.schemaSyncedAt,
			sortOrder: toolData.sortOrder,
			enabled: toolData.enabled,
		});

		publishToolInventoryEventsSoon(
			context,
			app,
			orgId,
			tool.toolTypeId === "prompt",
		);

		return mapToolToSchema(tool);
	});

/**
 * Update an existing tool
 * PATCH /apps/{appId}/tools/{toolId}
 */
export const updateAppTool = authedAppToolsOs.update
	.use(AUTHZ.toolsWrite)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const toolUuid = input.toolId; // UUID from path (always present)
		const appId = input.appId;

		if (!toolUuid) {
			throw createError(ErrorCodes.BAD_REQUEST, "Tool ID is required");
		}

		const {
			orgId,
			app,
			tool: existingTool,
		} = await requireToolForApp(db, context, appId, toolUuid);

		const nextInputSchema =
			input.inputSchema !== undefined
				? input.inputSchema
				: existingTool.inputSchema;
		const nextOutputSchema =
			input.outputSchema !== undefined
				? input.outputSchema
				: existingTool.outputSchema;
		const nextAdapterScope =
			input.adapterScope !== undefined
				? input.adapterScope
				: existingTool.adapterScope;

		const validation = await validateAppToolConfig(db, appId, {
			config: input.config,
			inputSchema: nextInputSchema,
			outputSchema: nextOutputSchema,
			adapterScope: nextAdapterScope,
		});
		requireValidAppToolConfig(validation);

		const { widgetKey, writeCapability, meta, config } = normalizeAppToolUpdate(
			input,
			existingTool,
		);

		const tool = await upsertTool(db, {
			id: toolUuid,
			appId,
			// toolId (logical identifier) is immutable — never overwrite from path UUID
			toolId: existingTool.toolId,
			toolTypeId:
				input.toolTypeId !== undefined
					? input.toolTypeId
					: existingTool.toolTypeId,
			title: input.title !== undefined ? input.title : existingTool.title,
			description:
				input.description !== undefined
					? input.description
					: existingTool.description,
			inputSchema: nextInputSchema,
			outputSchema: nextOutputSchema,
			adapterScope: nextAdapterScope,
			resultStrategy:
				input.resultStrategy !== undefined
					? input.resultStrategy
					: existingTool.resultStrategy,
			outputTemplate:
				input.outputTemplate !== undefined
					? input.outputTemplate
					: existingTool.outputTemplate,
			widgetRoute:
				input.widgetRoute !== undefined
					? input.widgetRoute
					: existingTool.widgetRoute,
			widgetKey,
			widgetAccessible:
				input.widgetAccessible !== undefined
					? input.widgetAccessible
					: existingTool.widgetAccessible,
			authRequired:
				input.authRequired !== undefined
					? input.authRequired
					: (existingTool.authRequired ?? false),
			visibility:
				input.visibility !== undefined
					? input.visibility
					: existingTool.visibility,
			icons: input.icons !== undefined ? input.icons : existingTool.icons,
			executionTaskSupport:
				input.executionTaskSupport !== undefined
					? input.executionTaskSupport
					: existingTool.executionTaskSupport,
			annotations:
				input.annotations !== undefined
					? input.annotations
					: existingTool.annotations,
			writeCapability,
			actionType:
				input.actionType !== undefined
					? input.actionType
					: existingTool.actionType,
			sensitiveData: input.sensitiveData ?? existingTool.sensitiveData,
			publicEgress: input.publicEgress ?? existingTool.publicEgress,
			meta,
			invocationStatus:
				input.invocationStatus !== undefined
					? input.invocationStatus
					: existingTool.invocationStatus,
			fileParams:
				input.fileParams !== undefined
					? input.fileParams
					: existingTool.fileParams,
			widgetDescription:
				input.widgetDescription !== undefined
					? input.widgetDescription
					: existingTool.widgetDescription,
			widgetPrefersBorder:
				input.widgetPrefersBorder !== undefined
					? input.widgetPrefersBorder
					: existingTool.widgetPrefersBorder,
			widgetDomain:
				input.widgetDomain !== undefined
					? input.widgetDomain
					: existingTool.widgetDomain,
			config,
			schemaDialect:
				input.schemaDialect !== undefined
					? input.schemaDialect
					: existingTool.schemaDialect,
			schemaSource:
				input.schemaSource !== undefined
					? input.schemaSource
					: existingTool.schemaSource,
			schemaSourceRef:
				input.schemaSourceRef !== undefined
					? input.schemaSourceRef
					: existingTool.schemaSourceRef,
			schemaSourceHash:
				input.schemaSourceHash !== undefined
					? input.schemaSourceHash
					: existingTool.schemaSourceHash,
			schemaSyncedAt:
				input.schemaSyncedAt !== undefined
					? input.schemaSyncedAt
					: existingTool.schemaSyncedAt,
			sortOrder:
				input.sortOrder !== undefined
					? input.sortOrder
					: existingTool.sortOrder,
			enabled:
				input.enabled !== undefined ? input.enabled : existingTool.enabled,
		});

		publishToolInventoryEventsSoon(
			context,
			app,
			orgId,
			tool.toolTypeId === "prompt" || existingTool.toolTypeId === "prompt",
		);

		return mapToolToSchema(tool);
	});

/**
 * Delete a tool
 * DELETE /apps/{appId}/tools/{toolId}
 */
export const deleteAppTool = authedAppToolsOs.delete
	.use(AUTHZ.toolsWrite)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId, toolId } = input;

		const {
			orgId,
			app,
			tool: existingTool,
		} = await requireToolForApp(db, context, appId, toolId);

		await deleteTool(db, toolId);
		publishToolInventoryEventsSoon(
			context,
			app,
			orgId,
			existingTool.toolTypeId === "prompt",
		);

		return {
			success: true as const,
			message: `Tool "${existingTool.title}" deleted successfully`,
		};
	});

/**
 * Enable a tool
 * POST /apps/{appId}/tools/{toolId}/enable
 */
export const enableAppTool = authedAppToolsOs.enable
	.use(AUTHZ.toolsWrite)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId, toolId } = input;

		const { orgId, app } = await requireToolForApp(db, context, appId, toolId);

		await toggleToolEnabled(db, toolId, true);

		const tool = await getToolById(db, toolId);
		if (!tool) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to enable tool",
			);
		}
		publishToolInventoryEventsSoon(
			context,
			app,
			orgId,
			tool.toolTypeId === "prompt",
		);

		return mapToolToSchema(tool);
	});

/**
 * Disable a tool
 * POST /apps/{appId}/tools/{toolId}/disable
 */
export const disableAppTool = authedAppToolsOs.disable
	.use(AUTHZ.toolsWrite)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId, toolId } = input;

		const { orgId, app } = await requireToolForApp(db, context, appId, toolId);

		await toggleToolEnabled(db, toolId, false);

		const tool = await getToolById(db, toolId);
		if (!tool) {
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"Failed to disable tool",
			);
		}
		publishToolInventoryEventsSoon(
			context,
			app,
			orgId,
			tool.toolTypeId === "prompt",
		);

		return mapToolToSchema(tool);
	});

/**
 * Reorder tools
 * PUT /apps/{appId}/tools/order
 */
export const reorderAppTools = authedAppToolsOs.reorder
	.use(AUTHZ.toolsWrite)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId, toolIds } = input;

		const { orgId, app } = await requireAppContext(db, context, appId);

		const uniqueToolIds = [...new Set(toolIds)];
		const tools = await listToolTypesByAppAndIds(db, app.id, uniqueToolIds);
		if (tools.length !== uniqueToolIds.length) {
			throw createError(ErrorCodes.NOT_FOUND, "Tool not found");
		}

		// Build updates array with new sort orders
		const updates = toolIds.map((toolId: string, index: number) => ({
			toolId,
			sortOrder: index,
		}));

		await bulkUpdateToolSortOrders(db, updates);
		publishToolInventoryEventsSoon(
			context,
			app,
			orgId,
			tools.some((tool) => tool.toolTypeId === "prompt"),
		);

		return {
			success: true as const,
			updated: updates.length,
		};
	});

export const preflightAppToolConfig = authedAppToolsOs.preflight
	.use(AUTHZ.toolsWrite)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const { appId, toolId, adapterScope, operation } = input;

		await requireAppContext(db, context, appId);
		const validation = await validateAppToolConfig(db, appId, input, {
			toolId,
			operation,
		});
		const adapterScopeSimulation = await simulateAdapterScope(
			db,
			appId,
			adapterScope,
		);

		return {
			valid: validation.valid,
			errors: validation.errors,
			warnings: [...validation.warnings, ...adapterScopeSimulation.warnings],
			simulation: {
				operation,
				wouldPersist: validation.valid,
				requiresMcpRefresh: true as const,
				adapterScope: adapterScopeSimulation.adapterScope,
				authRequired: input.authRequired,
			},
		};
	});
