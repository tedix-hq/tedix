import { deriveToolWriteCapability } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { declaredToolClass } from "@tedix/api-contract/utils/tool-declared-class";
import type { DbClient } from "@tedix/db/client";
import {
	bulkUpdateToolSortOrders,
	deleteTool,
	getToolByAppAndToolId,
	getToolById,
	toggleToolEnabled,
	upsertTool,
} from "@tedix/db/queries/tools";
import { toJsonRecord } from "@tedix/db/utils/json";
import { publishMcpListChangedEventsSoon } from "../../lib/mcp-subscriptions";
import {
	mergeValidationResults,
	validateAdapterScopeString,
	validateToolIdStyle,
	validateToolIdWriteState,
	validateToolSchema,
} from "../../services/mcp-config-validation";
import {
	metaStatesRiskTier,
	resolveToolClassForSave,
} from "../../services/tool-class-declaration";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import {
	mapToolToSchema,
	requireAppContext,
	requireToolForApp,
	validateAndFixLayoutSpec,
} from "./app-tool-mapping";
import { authedAppToolsOs } from "./app-tool-procedures";
import {
	simulateAdapterScope,
	validateToolAdapterScopeForApp,
} from "./app-tool-scopes";

/**
 * Every app_tools mutation changes tools/list AND the derived ui:// widget
 * resource list (each row projects a widget-template resource); prompt-type
 * rows (toolTypeId "prompt") additionally surface in prompts/list.
 */
function publishToolInventoryEventsSoon(
	context: BaseContext,
	app: {
		id: string;
		slug: string;
		primaryDomain: string | null;
		customMcpDomain: string | null;
	},
	orgId: string,
	promptListChanged: boolean,
): void {
	publishMcpListChangedEventsSoon(
		context.waitUntil,
		context.env,
		{
			apps: [app],
			organizationId: orgId,
		},
		[
			"notifications/tools/list_changed",
			"notifications/resources/list_changed",
			...(promptListChanged
				? (["notifications/prompts/list_changed"] as const)
				: []),
		],
	);
}

/**
 * Enforce naming only for a new logical app/tool key. Create is an upsert and
 * production contains upstream-generated names that predate Tedix's naming
 * rule, so a static allowlist would become stale whenever an import adds a new
 * upstream tool. Existing rows remain writable and surface an advisory warning;
 * a genuinely new non-conforming id is rejected.
 */
async function validateToolIdForWrite(
	db: DbClient,
	appId: string,
	toolId: string,
	operation: "create" | "update",
) {
	const strict = validateToolIdStyle(toolId);
	if (strict.valid) return strict;
	const exists =
		operation === "update" ||
		(await getToolByAppAndToolId(db, appId, toolId)) !== undefined;
	return validateToolIdWriteState(toolId, { operation, exists });
}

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
		const toolIdValidation = await validateToolIdForWrite(
			db,
			appId,
			toolData.toolId,
			"create",
		);

		const validation = mergeValidationResults(
			validateToolSchema(toolData.inputSchema, "inputSchema"),
			validateToolSchema(toolData.outputSchema, "outputSchema"),
			validateAdapterScopeString(toolData.adapterScope),
			toolIdValidation,
		);
		const adapterScopeValidation = await validateToolAdapterScopeForApp(
			db,
			appId,
			toolData.adapterScope,
		);
		const mergedValidation = mergeValidationResults(
			validation,
			adapterScopeValidation,
		);
		if (!mergedValidation.valid) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Invalid tool config: ${mergedValidation.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`,
			);
		}
		if (mergedValidation.warnings.length > 0) {
			console.warn(
				`[app-tools.create] ${appId}/${toolData.toolId}: ${mergedValidation.warnings
					.map((warning) => `${warning.path}: ${warning.message}`)
					.join("; ")}`,
			);
		}

		// Validate json-render layout spec if present
		const validatedConfig = validateAndFixLayoutSpec(
			toolData.widgetKey,
			toolData.config as Record<string, unknown> | null | undefined,
		);

		// Declaration wins when supplied; otherwise derive it from the
		// annotations. A tool that states neither is refused, not saved
		// unclassified.
		const createMeta =
			toolData.meta == null ? toolData.meta : toJsonRecord(toolData.meta);
		const createConfig =
			validatedConfig == null ? validatedConfig : toJsonRecord(validatedConfig);
		// Create also re-submits a tool that already exists. A request that
		// says nothing about the class then keeps the stored one.
		const resubmitted = await getToolByAppAndToolId(db, appId, toolData.toolId);
		const createWriteCapability =
			toolData.writeCapability !== undefined
				? toolData.writeCapability
				: (deriveToolWriteCapability(toolData.annotations) ??
					resubmitted?.writeCapability ??
					null);
		const createClass = resolveToolClassForSave({
			toolId: toolData.toolId,
			toolTypeId: toolData.toolTypeId,
			writeCapability: createWriteCapability,
			meta: createMeta,
			config: createConfig,
			classStated: toolData.writeCapability != null,
			tierStated: metaStatesRiskTier(createMeta),
		});
		if (!createClass.ok)
			throw createError(ErrorCodes.BAD_REQUEST, createClass.reason);

		// Create the tool using upsertTool (it will create if not exists)
		// Cast JSON values to DB schema types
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
			writeCapability: createWriteCapability,
			actionType: toolData.actionType,
			sensitiveData: toolData.sensitiveData,
			publicEgress: toolData.publicEgress,
			meta: createClass.meta,
			invocationStatus: toolData.invocationStatus,
			fileParams: toolData.fileParams,
			widgetDescription: toolData.widgetDescription,
			widgetPrefersBorder: toolData.widgetPrefersBorder,
			widgetDomain: toolData.widgetDomain,
			config: createConfig,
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

		const validation = mergeValidationResults(
			validateToolSchema(nextInputSchema, "inputSchema"),
			validateToolSchema(nextOutputSchema, "outputSchema"),
			validateAdapterScopeString(nextAdapterScope),
		);
		const adapterScopeValidation = await validateToolAdapterScopeForApp(
			db,
			appId,
			nextAdapterScope,
		);
		const mergedValidation = mergeValidationResults(
			validation,
			adapterScopeValidation,
		);
		if (!mergedValidation.valid) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Invalid tool config: ${mergedValidation.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`,
			);
		}

		// Validate json-render layout spec if present
		const nextWidgetKey =
			input.widgetKey !== undefined ? input.widgetKey : existingTool.widgetKey;
		const nextConfig =
			input.config !== undefined
				? (input.config as Record<string, unknown> | null)
				: (existingTool.config as Record<string, unknown> | null);
		const validatedUpdateConfig = validateAndFixLayoutSpec(
			nextWidgetKey,
			nextConfig,
		);

		// An explicit declaration wins. Otherwise, changing the annotations
		// re-derives the column (they are the same statement in two shapes),
		// and leaving both alone keeps whatever is stored.
		const updateWriteCapability =
			input.writeCapability !== undefined
				? input.writeCapability
				: input.annotations !== undefined
					? deriveToolWriteCapability(input.annotations)
					: existingTool.writeCapability;
		const updateMeta =
			input.meta !== undefined
				? input.meta === null
					? null
					: toJsonRecord(input.meta)
				: existingTool.meta;
		const updateConfig =
			validatedUpdateConfig == null
				? validatedUpdateConfig
				: toJsonRecord(validatedUpdateConfig);
		// A row stays declared only while each half is stated: by this request,
		// or by the earlier one when this request leaves that half alone.
		const wasDeclared = declaredToolClass(existingTool) !== null;
		const classUntouched =
			input.writeCapability === undefined && input.annotations === undefined;
		const updateClass = resolveToolClassForSave({
			toolId: existingTool.toolId,
			toolTypeId: input.toolTypeId ?? existingTool.toolTypeId,
			writeCapability: updateWriteCapability,
			meta: updateMeta,
			config: updateConfig,
			classStated:
				input.writeCapability != null || (classUntouched && wasDeclared),
			tierStated:
				input.meta !== undefined ? metaStatesRiskTier(updateMeta) : wasDeclared,
		});
		if (!updateClass.ok)
			throw createError(ErrorCodes.BAD_REQUEST, updateClass.reason);

		// Update the tool using upsertTool with existing ID
		// Cast JSON values to the DB schema types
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
			widgetKey:
				input.widgetKey !== undefined
					? input.widgetKey
					: existingTool.widgetKey,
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
			writeCapability: updateWriteCapability,
			actionType:
				input.actionType !== undefined
					? input.actionType
					: existingTool.actionType,
			sensitiveData: input.sensitiveData ?? existingTool.sensitiveData,
			publicEgress: input.publicEgress ?? existingTool.publicEgress,
			meta: updateClass.meta,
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
			config: updateConfig,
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

		// Verify all tools exist and belong to the app
		let promptListChanged = false;
		for (const toolId of toolIds) {
			const tool = await getToolById(db, toolId);
			if (!tool) {
				throw createError(ErrorCodes.NOT_FOUND, `Tool ${toolId} not found`);
			}
			if (tool.appId !== appId) {
				throw createError(
					ErrorCodes.FORBIDDEN,
					`Tool ${toolId} does not belong to this app`,
				);
			}
			if (tool.toolTypeId === "prompt") promptListChanged = true;
		}

		// Build updates array with new sort orders
		const updates = toolIds.map((toolId: string, index: number) => ({
			toolId,
			sortOrder: index,
		}));

		await bulkUpdateToolSortOrders(db, updates);
		publishToolInventoryEventsSoon(context, app, orgId, promptListChanged);

		return {
			success: true as const,
			updated: updates.length,
		};
	});

export const preflightAppToolConfig = authedAppToolsOs.preflight
	.use(AUTHZ.toolsWrite)
	.handler(async ({ input, context }) => {
		const { db } = context;
		const {
			appId,
			toolId,
			inputSchema,
			outputSchema,
			adapterScope,
			operation,
		} = input;

		await requireAppContext(db, context, appId);
		const toolIdValidation =
			toolId === undefined
				? undefined
				: await validateToolIdForWrite(db, appId, toolId, operation);

		const validation = mergeValidationResults(
			validateToolSchema(inputSchema, "inputSchema"),
			validateToolSchema(outputSchema, "outputSchema"),
			validateAdapterScopeString(adapterScope),
			...(toolIdValidation ? [toolIdValidation] : []),
		);
		const adapterScopeValidation = await validateToolAdapterScopeForApp(
			db,
			appId,
			adapterScope,
		);
		const mergedValidation = mergeValidationResults(
			validation,
			adapterScopeValidation,
		);
		const adapterScopeSimulation = await simulateAdapterScope(
			db,
			appId,
			adapterScope,
		);

		return {
			valid: mergedValidation.valid,
			errors: mergedValidation.errors,
			warnings: [
				...mergedValidation.warnings,
				...adapterScopeSimulation.warnings,
			],
			simulation: {
				operation,
				wouldPersist: mergedValidation.valid,
				requiresMcpRefresh: true as const,
				adapterScope: adapterScopeSimulation.adapterScope,
				authRequired: input.authRequired,
			},
		};
	});
