import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { retainDeclaredRpcParams } from "./handler-context-params";
import { buildRpcToolHeaders } from "./handler-rpc-headers";
import { mapRpcToolParams } from "./handler-rpc-params";
import { resolveRpcToolTedi } from "./handler-rpc-tedi";
import type { RpcToolResult, ToolExecutionContext } from "./handler-types";

interface RpcToolRequest {
	params: Record<string, unknown>;
	headers: Record<string, string>;
	orgId: string | undefined;
}

export async function buildRpcToolRequest(
	input: Record<string, unknown>,
	ctx: ToolExecutionContext<ToolConfig>,
	config: ToolConfig,
	endpoint: string,
	transport: string,
): Promise<RpcToolRequest | RpcToolResult> {
	const mapped = mapRpcToolParams(input, config, endpoint, transport);
	if ("status" in mapped) return mapped;
	const { params } = mapped;

	const tedi = await resolveRpcToolTedi(
		params,
		input,
		ctx,
		config,
		endpoint,
		transport,
	);
	if ("status" in tedi) return tedi;

	const { headers, orgId } = await buildRpcToolHeaders(
		params,
		ctx,
		config,
		endpoint,
		transport,
		tedi.verifiedCredentialTediActor,
	);
	// Custom headers can consume mapped params before the RPC body is pruned.
	if (transport === "rpc") retainDeclaredRpcParams(endpoint, params, input);

	return { params, headers, orgId };
}
