import { resolveUpstreamToolsInternally } from "./aggregate-internal-tools";
import type { InternalAppTool } from "./aggregate-types";

export async function loadGatewayToolDefinition(
	tool: InternalAppTool,
	env: CloudflareEnv,
	ctx: ExecutionContext,
	activation: { value: string; cacheable: boolean },
): Promise<InternalAppTool> {
	const { gatewayIndexSource: source, ...indexed } = tool;
	const appId = indexed.config?._sourceAppId;
	if (!source || typeof appId !== "string")
		throw new Error("Gateway tool definition has no source identity");
	const result = await resolveUpstreamToolsInternally(
		source,
		env,
		{ toolIds: [source.toolId] },
		activation.value,
		activation.cacheable,
		ctx,
	);
	const full = result.tools.find(
		(row) => row.id === tool.id && row.toolId === source.toolId,
	);
	if (
		result.appId !== appId ||
		!full ||
		full.updatedAt !== tool.updatedAt ||
		full.schemaSourceHash !== tool.schemaSourceHash
	)
		throw new Error(
			"Gateway tool definition has changed. Retry after the catalog refreshes.",
		);
	// The contract row retains policy and mount overrides from the aggregate
	// traversal, including per-host account and endpoint bindings. Restore
	// only the fields omitted by the contract projection of the same row.
	const { _discoveryShard, ...config } = indexed.config ?? {};
	return {
		...indexed,
		config,
		inputSchema: full.inputSchema,
		outputSchema: full.outputSchema,
		outputTemplate: full.outputTemplate,
		icons: full.icons,
		toolCspDomains: full.toolCspDomains,
	};
}
