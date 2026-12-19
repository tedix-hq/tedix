import { type BaseContext, ErrorCodes, createError } from "../../orpc";
import type { OpenApiImportInput } from "@tedix/api-contract/schemas/catalog-openapi";
import {
	EMPTY_TOOL_INPUT_SCHEMA,
	type ToolInputJsonSchema,
	ToolInputJsonSchemaSchema,
	type ToolJsonSchema,
	ToolJsonSchemaSchema,
} from "@tedix/api-contract/schemas/tools";
import { getAppByIdForOrganization } from "@tedix/db/queries/app-records";
import { getLinkedOpenApiCatalogSnapshot } from "@tedix/db/queries/apps";
import {
	hasCatalogOperatorAccess,
	hasTenantOpenApiImportAccess,
} from "../catalog-operator-access";

export type WorkflowBinding<TPayload> = {
	create(input: { params: TPayload }): Promise<{
		id: string;
	}>;
};

export function openApiSyncWorkflow(context: BaseContext) {
	const workflow = (
		context.env as CloudflareEnv & {
			OPENAPI_SYNC_WORKFLOW?: WorkflowBinding<Record<string, unknown>>;
		}
	).OPENAPI_SYNC_WORKFLOW;
	if (!workflow) {
		throw createError(
			ErrorCodes.INTERNAL_SERVER_ERROR,
			"OPENAPI_SYNC_WORKFLOW not configured",
		);
	}
	return workflow;
}

export async function queueOpenApiSyncWorkflow(
	context: BaseContext,
	input: Record<string, unknown> & {
		appId: string;
		dryRun?: boolean;
	},
) {
	const workflow = openApiSyncWorkflow(context);
	const params = {
		...input,
		dryRun: input.dryRun ?? false,
	};
	const instance = await workflow.create({
		params,
	});
	return {
		appId: input.appId,
		workflowId: instance.id,
		status: "queued" as const,
		message: `OpenAPI sync queued for app ${input.appId}`,
	};
}

export async function requireOpenApiImportAccess(
	context: BaseContext,
	input: OpenApiImportInput,
): Promise<void> {
	if (hasCatalogOperatorAccess(context)) return;
	// Scope the lookup to the caller's organization so another organization's
	// app id gets the same NOT_FOUND as an id that does not exist.
	const app = context.organizationId
		? await getAppByIdForOrganization(
				context.db,
				input.appId,
				context.organizationId,
			)
		: null;
	if (!app) {
		throw createError(ErrorCodes.NOT_FOUND, `App not found: ${input.appId}`);
	}
	const linked = await getLinkedOpenApiCatalogSnapshot(context.db, input.appId);
	const target = {
		...app,
		catalogToolSource: linked?.toolSource ?? null,
	};
	if (!hasTenantOpenApiImportAccess(context, target, input)) {
		throw createError(
			ErrorCodes.FORBIDDEN,
			"OpenAPI import requires platform catalog access or an org-owned OpenAPI base app",
		);
	}
}

export function normalizeToolJsonSchema(schema: unknown): ToolInputJsonSchema {
	const parsed = ToolInputJsonSchemaSchema.safeParse(schema);
	return parsed.success ? parsed.data : EMPTY_TOOL_INPUT_SCHEMA;
}

export function normalizeOutputJsonSchema(
	schema: unknown,
): ToolJsonSchema | null {
	if (schema == null) return null;
	const parsed = ToolJsonSchemaSchema.safeParse(schema);
	return parsed.success ? parsed.data : null;
}
