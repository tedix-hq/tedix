import { autoFixSpec, isNonEmptySpec, validateSpec } from "@json-render/core";
import type { DbClient } from "@tedix/db/client";
import { getAppMetadataJson } from "@tedix/db/queries/app-records";
import { getToolByIdForOrganization } from "@tedix/db/queries/tools/app-tools";
import { requireAppForOrg } from "../app-scope";
import { requireOrgId } from "../org-scope";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { normalizeAppMetadata } from "./app-metadata";

/**
 * Validate and auto-fix json-render layout specs before persisting to D1.
 * Only applies when widgetKey is 'render' and config.layoutSpec is present.
 */
export function validateAndFixLayoutSpec(
	widgetKey: string | null | undefined,
	config: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null | undefined {
	if (widgetKey !== "render" || !config || !isNonEmptySpec(config.layoutSpec)) {
		return config;
	}

	const { valid } = validateSpec(config.layoutSpec as never);
	if (valid) return config;

	// Lossless fixes only. json-render's autofix defaults to `lossy: true`,
	// which prunes dangling child references — on a persistence path that
	// silently deletes a branch of the tenant's UI and reports success. We
	// relocate misplaced fields and reject anything that would only validate by
	// dropping content, so the caller regenerates instead of losing it.
	const { spec: fixedSpec } = autoFixSpec(config.layoutSpec as never, {
		lossy: false,
	});
	const recheck = validateSpec(fixedSpec);
	if (!recheck.valid) {
		const msgs = (recheck.issues ?? [])
			.map((i: { message: string }) => i.message)
			.join(", ");
		// Name what a lossy pass WOULD have discarded, so the error explains why
		// a spec that used to persist no longer does.
		const lossy = autoFixSpec(config.layoutSpec as never)
			.fixDetails.filter((fix) => fix.lossy)
			.map((fix) => fix.message);
		const suffix =
			lossy.length > 0 ? ` (refusing to discard: ${lossy.join(", ")})` : "";
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Invalid layout spec: ${msgs}${suffix}`,
		);
	}

	// Lossless repairs only relocate misplaced fields, so persisting the fixed
	// spec cannot change what renders.
	return { ...config, layoutSpec: fixedSpec };
}

export function readMcpConfig(
	app: unknown,
): Record<string, unknown> | undefined {
	const metadata = normalizeAppMetadata(getAppMetadataJson(app as never));
	return (metadata?.mcpConfig ?? undefined) as
		| Record<string, unknown>
		| undefined;
}

/**
 * Map DB tool to contract schema
 * AppToolSchema doesn't include appId field
 */
export function mapToolToSchema(
	tool: Awaited<ReturnType<typeof getToolByIdForOrganization>>,
) {
	if (!tool) {
		throw createError(ErrorCodes.INTERNAL_SERVER_ERROR, "Tool is null");
	}

	return {
		id: tool.id,
		toolId: tool.toolId,
		toolTypeId: tool.toolTypeId,
		title: tool.title,
		description: tool.description,
		inputSchema: tool.inputSchema,
		outputSchema: tool.outputSchema,
		adapterScope: tool.adapterScope,
		resultStrategy: tool.resultStrategy,
		outputTemplate: tool.outputTemplate,
		widgetRoute: tool.widgetRoute,
		widgetKey: tool.widgetKey,
		widgetAccessible: tool.widgetAccessible,
		authRequired: tool.authRequired ?? false,
		visibility: tool.visibility,
		icons: tool.icons,
		executionTaskSupport: tool.executionTaskSupport,
		annotations: tool.annotations,
		writeCapability: tool.writeCapability,
		actionType: tool.actionType,
		sensitiveData: tool.sensitiveData,
		publicEgress: tool.publicEgress,
		meta: tool.meta,
		invocationStatus: tool.invocationStatus,
		fileParams: tool.fileParams,
		widgetDescription: tool.widgetDescription,
		widgetPrefersBorder: tool.widgetPrefersBorder,
		widgetDomain: tool.widgetDomain,
		config: tool.config,
		schemaDialect: tool.schemaDialect,
		schemaSource: tool.schemaSource,
		schemaSourceRef: tool.schemaSourceRef,
		schemaSourceHash: tool.schemaSourceHash,
		schemaSyncedAt: tool.schemaSyncedAt,
		sortOrder: tool.sortOrder,
		enabled:
			tool.enabled &&
			(tool.reviewState !== "pending" || tool.reviewPending != null),
		reviewState: tool.reviewState,
		hasPendingDefinition: tool.reviewPending != null,
		createdAt: tool.createdAt,
		updatedAt: tool.updatedAt,
	};
}

/**
 * Shared helper: validate org context + app ownership.
 * Use for handlers that operate on an app but not a specific tool.
 */
export async function requireAppContext(
	db: DbClient,
	context: BaseContext,
	appId: string,
) {
	const orgId = requireOrgId(context);
	const app = await requireAppForOrg(db, orgId, appId);
	return { orgId, app };
}

/**
 * Shared helper: validate org context + app ownership + tool existence & ownership.
 * Use for handlers that operate on a specific tool within an app.
 */
export async function requireToolForApp(
	db: DbClient,
	context: BaseContext,
	appId: string,
	toolId: string,
) {
	const orgId = requireOrgId(context);
	const app = await requireAppForOrg(db, orgId, appId);
	const tool = await getToolByIdForOrganization(db, {
		organizationId: orgId,
		toolId,
	});
	if (!tool || tool.appId !== appId) {
		throw createError(ErrorCodes.NOT_FOUND, "Tool not found");
	}
	return { orgId, app, tool };
}
