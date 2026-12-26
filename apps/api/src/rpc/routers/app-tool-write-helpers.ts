import type {
	CreateAppToolInput,
	UpdateAppToolInput,
} from "@tedix/api-contract/contracts/app-tools";
import { deriveToolWriteCapability } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { declaredToolClass } from "@tedix/api-contract/utils/tool-declared-class";
import type { DbClient } from "@tedix/db/client";
import { getToolByAppAndToolId } from "@tedix/db/queries/tools/app-tools";
import type { AppTool } from "@tedix/db/schema/tools";
import { toJsonRecord } from "@tedix/db/utils/json";
import { publishMcpListChangedEventsSoon } from "../../lib/mcp-cache-invalidation";
import {
	mergeValidationResults,
	validateAdapterScopeString,
	validateToolIdStyle,
	validateToolIdWriteState,
	validateToolSchema,
	type ValidationResult,
} from "../../services/mcp-config-validation";
import {
	metaStatesRiskTier,
	resolveToolClassForSave,
} from "../../services/tool-class-declaration";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { validateAndFixLayoutSpec } from "./app-tool-mapping";
import { validateToolAdapterScopeForApp } from "./app-tool-scopes";

/**
 * Every app_tools mutation changes tools/list AND the derived ui:// widget
 * resource list (each row projects a widget-template resource); prompt-type
 * rows (toolTypeId "prompt") additionally surface in prompts/list.
 */
export function publishToolInventoryEventsSoon(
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

export async function validateAppToolConfig(
	db: DbClient,
	appId: string,
	input: {
		config?: CreateAppToolInput["config"];
		inputSchema?: unknown;
		outputSchema?: unknown;
		adapterScope?: string | null;
	},
	naming?: { toolId: string | undefined; operation: "create" | "update" },
) {
	const toolIdValidation =
		naming?.toolId === undefined
			? undefined
			: await validateToolIdForWrite(
					db,
					appId,
					naming.toolId,
					naming.operation,
				);
	const validation = mergeValidationResults(
		validateToolSchema(input.inputSchema, "inputSchema"),
		validateToolSchema(input.outputSchema, "outputSchema"),
		validateAdapterScopeString(input.adapterScope),
		...(toolIdValidation ? [toolIdValidation] : []),
	);
	const auth = input.config?.auth;
	if (
		auth &&
		typeof auth === "object" &&
		!Array.isArray(auth) &&
		auth.type === "connection" &&
		(typeof auth.connectionId !== "string" || !auth.connectionId.trim())
	) {
		validation.errors.push({
			path: "config.auth.connectionId",
			message:
				"providerId" in auth
					? "Use connectionId instead of providerId to identify the connection."
					: "Enter a connectionId for this tool.",
		});
	}
	const adapterScopeValidation = await validateToolAdapterScopeForApp(
		db,
		appId,
		input.adapterScope,
	);
	return mergeValidationResults(validation, adapterScopeValidation);
}

export function requireValidAppToolConfig(validation: ValidationResult): void {
	if (!validation.valid) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Invalid tool config: ${validation.errors.map((e) => `${e.path}: ${e.message}`).join("; ")}`,
		);
	}
}

export async function normalizeAppToolCreate(
	db: DbClient,
	appId: string,
	input: CreateAppToolInput,
) {
	const validatedConfig = validateAndFixLayoutSpec(
		input.widgetKey,
		input.config,
	);
	const meta = input.meta == null ? input.meta : toJsonRecord(input.meta);
	const config =
		validatedConfig == null ? validatedConfig : toJsonRecord(validatedConfig);
	// Create also re-submits a tool that already exists. A request that
	// says nothing about the class then keeps the stored one.
	const resubmitted = await getToolByAppAndToolId(db, appId, input.toolId);
	const writeCapability =
		input.writeCapability !== undefined
			? input.writeCapability
			: (deriveToolWriteCapability(input.annotations) ??
				resubmitted?.writeCapability ??
				null);
	const toolClass = resolveToolClassForSave({
		toolId: input.toolId,
		toolTypeId: input.toolTypeId,
		writeCapability,
		meta,
		config,
		classStated: input.writeCapability != null,
		tierStated: metaStatesRiskTier(meta),
	});
	if (!toolClass.ok)
		throw createError(ErrorCodes.BAD_REQUEST, toolClass.reason);

	return { writeCapability, meta: toolClass.meta, config };
}

export function normalizeAppToolUpdate(
	input: UpdateAppToolInput,
	existingTool: AppTool,
) {
	const widgetKey =
		input.widgetKey !== undefined ? input.widgetKey : existingTool.widgetKey;
	const nextConfig =
		input.config !== undefined ? input.config : existingTool.config;
	const validatedConfig = validateAndFixLayoutSpec(widgetKey, nextConfig);

	// An explicit declaration wins. Otherwise, changing the annotations
	// re-derives the column (they are the same statement in two shapes),
	// and leaving both alone keeps whatever is stored.
	const writeCapability =
		input.writeCapability !== undefined
			? input.writeCapability
			: input.annotations !== undefined
				? deriveToolWriteCapability(input.annotations)
				: existingTool.writeCapability;
	const meta =
		input.meta !== undefined
			? input.meta === null
				? null
				: toJsonRecord(input.meta)
			: existingTool.meta;
	const config =
		validatedConfig == null ? validatedConfig : toJsonRecord(validatedConfig);
	// A row stays declared only while each half is stated: by this request,
	// or by the earlier one when this request leaves that half alone.
	const wasDeclared = declaredToolClass(existingTool) !== null;
	const classUntouched =
		input.writeCapability === undefined && input.annotations === undefined;
	const toolClass = resolveToolClassForSave({
		toolId: existingTool.toolId,
		toolTypeId: input.toolTypeId ?? existingTool.toolTypeId,
		writeCapability,
		meta,
		config,
		classStated:
			input.writeCapability != null || (classUntouched && wasDeclared),
		tierStated:
			input.meta !== undefined ? metaStatesRiskTier(meta) : wasDeclared,
	});
	if (!toolClass.ok)
		throw createError(ErrorCodes.BAD_REQUEST, toolClass.reason);

	return { widgetKey, writeCapability, meta: toolClass.meta, config };
}
