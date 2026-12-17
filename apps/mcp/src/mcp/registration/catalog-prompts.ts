import {
	ProtocolError,
	ProtocolErrorCode,
	type GetPromptResult,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { SsrfBlockedError } from "@tedix/ssrf-guard";
import type { CatalogMcpPrompt, ServerContext } from "../server-context";
import { isTedixManagedMcpUrl } from "../managed-mcp-auth";
import {
	buildCatalogResourceHeaders,
	postUpstreamCatalogJson,
} from "./catalog-resource-reads";

function promptArgumentSchema(
	args: CatalogMcpPrompt["arguments"],
): Record<string, z.ZodType> {
	return Object.fromEntries(
		(args ?? []).map((arg) => {
			const schema = z.string().describe(arg.description ?? arg.name);
			return [arg.name, arg.required === false ? schema.optional() : schema];
		}),
	) as Record<string, z.ZodType>;
}

async function getUpstreamCatalogPrompt(
	agent: ServerContext,
	prompt: CatalogMcpPrompt,
	args: Record<string, string>,
	signal?: AbortSignal,
) {
	const endpoint =
		prompt.catalogMcp?.mcpEndpointNormalized ?? prompt.catalogMcp?.baseUrl;
	if (!endpoint) {
		throw new ProtocolError(
			ProtocolErrorCode.InternalError,
			"No upstream MCP endpoint is stored for this catalog prompt.",
		);
	}
	const isDev = agent.env.ENVIRONMENT === "development";
	type PromptJson = {
		result?: {
			description?: string;
			messages?: unknown[];
			_meta?: Record<string, unknown>;
		};
		error?: { message?: string; code?: number };
	};
	let response: Response;
	let json: PromptJson | null;
	try {
		({ response, json } = await postUpstreamCatalogJson<PromptJson>(
			endpoint,
			{
				method: "POST",
				headers: await buildCatalogResourceHeaders(agent, prompt),
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: crypto.randomUUID(),
					method: "prompts/get",
					params: {
						name: prompt.upstreamPromptName ?? prompt.promptName,
						arguments: args,
					},
				}),
			},
			{
				allowHttp: isDev,
				allowInternalHosts: isDev || isTedixManagedMcpUrl(endpoint),
			},
			signal,
			(reason) =>
				new ProtocolError(ProtocolErrorCode.InternalError, reason, {
					reason: "upstream_prompt_get_failed",
					promptName: prompt.promptName,
				}),
		));
	} catch (error) {
		if (error instanceof SsrfBlockedError) {
			throw new ProtocolError(
				ProtocolErrorCode.InternalError,
				`Upstream MCP endpoint blocked by SSRF protection: ${error.reason}`,
				{ reason: "upstream_endpoint_blocked", promptName: prompt.promptName },
			);
		}
		throw error;
	}
	if (!response.ok || json?.error || !Array.isArray(json?.result?.messages)) {
		throw new ProtocolError(
			ProtocolErrorCode.InternalError,
			json?.error?.message ??
				`Upstream prompt fetch failed (${response.status})`,
			{
				reason: "upstream_prompt_get_failed",
				promptName: prompt.promptName,
				status: response.status,
				upstreamCode: json?.error?.code,
			},
		);
	}
	return json.result as GetPromptResult;
}

export function registerCatalogMcpPrompts(agent: ServerContext): void {
	for (const prompt of agent.catalogPrompts) {
		const argsSchema = promptArgumentSchema(prompt.arguments);
		const registered = agent.server.registerPrompt(
			prompt.promptName,
			{
				title: prompt.title ?? undefined,
				description: prompt.description ?? undefined,
				argsSchema: z.object(argsSchema),
				icons: prompt.icons ?? undefined,
				_meta: prompt.meta ?? undefined,
			},
			(args, ctx) =>
				getUpstreamCatalogPrompt(
					agent,
					prompt,
					(args ?? {}) as Record<string, string>,
					ctx?.mcpReq?.signal,
				),
		);
		agent.registeredPrompts.set(prompt.promptName, registered);
	}
}
