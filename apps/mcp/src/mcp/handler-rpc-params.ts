import { OrgIdParamSchema } from "@tedix/api-contract/schemas/common";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { WorkItemIdOrPrefixSchema } from "@tedix/api-contract/schemas/work-item-id";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";
import { enforceContextParams } from "./handler-context-params";

export function mapRpcToolParams(
	input: Record<string, unknown>,
	config: ToolConfig,
	endpoint: string,
	transport: string,
): { params: Record<string, unknown> } | RpcToolResult {
	// Build request params from input via paramMap + staticParams
	// paramMap direction: { inputFieldName: apiFieldName }
	const params: Record<string, unknown> = { ...config.staticParams };
	if (config.paramMap) {
		for (const [inputKey, targetKey] of Object.entries(config.paramMap)) {
			const value = input[inputKey];
			// Skip undefined and empty arrays — AI hosts often send [] for optional array params
			if (value === undefined) continue;
			if (Array.isArray(value) && value.length === 0) continue;
			params[targetKey] = value;
		}
	} else {
		// No paramMap — pass all input through
		Object.assign(params, input);
	}

	// Code Mode inner calls can reach the transport without SDK input validation.
	if (
		transport === "rpc" &&
		endpoint === "workItems/listEvents" &&
		!WorkItemIdOrPrefixSchema.safeParse(params.id).success
	) {
		return {
			status: 400,
			data: {
				code: "BAD_REQUEST",
				error:
					"Pass the Work Item UUID or an unambiguous prefix of at least 8 hex characters in the id field.",
				retryable: false,
			},
		};
	}

	return { params };
}

export function enforceRpcToolContextParams(
	params: Record<string, unknown>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	endpoint: string,
	transport: string,
): RpcToolResult | undefined {
	// Security: Force-set appId and tediId from the authenticated context
	// for internal transports (rest/rpc) to prevent cross-app/cross-tedi
	// data access. The API layer enforces org-scoped access as the primary
	// guard — this is defense-in-depth.
	//
	// Config-driven: tools opt into cross-entity operations by setting
	// `allowExplicitAppId` or `allowExplicitTediId` in their D1 config.
	// No hardcoded endpoint lists — tedis self-configure without code deploys.
	enforceContextParams(params, ctx, config, endpoint, ctx.toolInputSchema);
	if (transport === "rpc" && endpoint === "members/listMembers") {
		// Code Mode knows the selected organization even when the caller omits
		// the input. This also covers platform callers, whom opt-in injection
		// skips so their explicit targets can pass through.
		const organizationId = OrgIdParamSchema.shape.organizationId;
		if (params.organizationId === undefined) {
			params.organizationId =
				organizationId.safeParse(ctx.callerIdentity?.organizationId).data ??
				ctx.app?.organizationId;
		}
		if (!organizationId.safeParse(params.organizationId).success) {
			return {
				status: 400,
				data: {
					code: "BAD_REQUEST",
					error: "Select an organization or pass its UUID in organizationId.",
					retryable: false,
				},
			};
		}
	}
	return undefined;
}
