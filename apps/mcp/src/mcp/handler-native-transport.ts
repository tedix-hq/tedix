import {
	HookTurnContextInputSchema,
	HookWorkBoundaryInputSchema,
} from "@tedix/api-contract/schemas/hook-context";
import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import {
	CatalogueDescribeInputSchema,
	CatalogueSearchInputSchema,
	CatalogueTransportConfigSchema,
	NativeProjectionTransportConfigSchema,
} from "@tedix/api-contract/schemas/tools";
import { toolConfigInvalid } from "./handler-errors";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";

export async function executeProjectionTransport(
	input: Record<string, unknown>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
): Promise<RpcToolResult> {
	const configured = NativeProjectionTransportConfigSchema.safeParse(config);
	if (!configured.success || !ctx.projectionTransport)
		return toolConfigInvalid("Native projection unavailable or invalid");
	const parsed = (
		configured.data.endpoint === "hooks/readTurnContext"
			? HookTurnContextInputSchema
			: HookWorkBoundaryInputSchema
	).safeParse(input);
	if (!parsed.success)
		return {
			status: 400,
			data: { error: "Invalid native projection arguments" },
		};
	return {
		status: 200,
		data: await ctx.projectionTransport(configured.data, parsed.data),
	};
}

export async function executeCatalogTransport(
	input: Record<string, unknown>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
): Promise<RpcToolResult> {
	const configured = CatalogueTransportConfigSchema.safeParse(config);
	if (!configured.success || !ctx.catalogTransport) {
		return toolConfigInvalid("Catalog transport unavailable or invalid");
	}
	const parsed = (
		configured.data.endpoint === "catalog/search"
			? CatalogueSearchInputSchema
			: CatalogueDescribeInputSchema
	).safeParse(input);
	if (!parsed.success)
		return { status: 400, data: { error: "Invalid catalog arguments" } };
	return {
		status: 200,
		data: await ctx.catalogTransport(configured.data, parsed.data),
	};
}
