import { wrapUntrustedInput } from "@tedix/chat-transport/untrusted-input";
import type { TedixMcpRuntimeBinding } from "@tedix/mcp-client-core/runtime";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import type { ToolSet } from "ai";
import {
	cacheEmbeddedToolSchemas,
	embeddedSchemaCacheKey,
	getCachedEmbeddedToolSchemas,
	readEmbeddedToolSchemas,
} from "./embedded-tool-schema-cache";
import { markMcpRuntimeWarmed } from "./mcp-ai-tool-execution";
import { tedixMcpAITools } from "./mcp-ai-tools";
import type { AgentMcpRuntime } from "./mcp-client-runtime";

/** Hydrate only the signed embedded tools using the turn's existing MCP runtime. */
export async function preparedTedixMcpAITools(
	runtime: AgentMcpRuntime,
	binding?: TedixMcpRuntimeBinding | null,
	now: () => number = Date.now,
): Promise<ToolSet> {
	const tools = tedixMcpAITools(runtime, binding);
	if (!binding?.toolArgumentConstraints) return tools;
	const started = performance.now();
	let source = "failed";
	let schemaCount = 0;
	try {
		const key = embeddedSchemaCacheKey(binding);
		const cached = getCachedEmbeddedToolSchemas(key, now);
		let resolution;
		if (cached) {
			source = "cache_hit";
			resolution = cached;
		} else {
			const pending = readEmbeddedToolSchemas(runtime, binding, key);
			source = pending.source;
			resolution = await pending.read;
		}
		const { schemas, missing } = resolution;
		schemaCount = schemas.length;
		if (!cached && missing.length)
			console.warn(
				"[Embedded capabilities] Admitted callables resolved no parameter schema:",
				missing.join(", "),
			);
		// Empty reads are retried. A resolved schema proves discovery already
		// synchronized this runtime; a cache hit alone does not.
		if (schemas.length && !cached) {
			markMcpRuntimeWarmed(runtime);
			cacheEmbeddedToolSchemas(key, resolution, now());
		}
		const callTool = tools.tedix_mcp_call_tool;
		if (callTool && schemas.length)
			callTool.description = `${callTool.description}

Exact admitted parameter schemas (metadata only; execution authorization is unchanged):
${wrapUntrustedInput(schemas.join("\n"), "embedded_tool_schemas")}`;
		// The signed allowlist can include tools that are not mounted.
		if (callTool && missing.length)
			callTool.description = `${callTool.description}

Not available in this session, despite appearing in the admitted list: ${missing.join(", ")}. Do not call these and do not retry them. If the request needs one, say that capability is unavailable here and offer what the available tools can answer.`;
	} catch (error) {
		source = "failed";
		console.error("[Embedded capabilities] Tool schema read failed", {
			exception: exceptionTopology(error),
		});
	} finally {
		try {
			console.log({
				_tr: "embedded_schema_prepare",
				runId: binding.runId ?? null,
				source,
				schemaCount,
				durationMs: Math.round(performance.now() - started),
			});
		} catch {
			/* telemetry must never break tool preparation */
		}
	}
	return tools;
}
