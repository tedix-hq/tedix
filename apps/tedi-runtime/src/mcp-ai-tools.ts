import type { TedixMcpRuntimeBinding } from "@tedix/mcp-client-core/runtime";
import { type ToolSet, tool } from "ai";
import * as z from "zod";
import { safeExecuteTool } from "./mcp-ai-tool-execution";
import type { AgentMcpRuntime } from "./mcp-client-runtime";

/**
 * @param binding — the CALLING turn's ledger binding, captured in each tool
 *   closure and threaded to `executeTool` so tool.started/completed events are
 *   attributed to (and sequenced within) THIS turn even when a concurrent turn
 *   shares the same `AgentMcpRuntime` instance. Omit only for callers with no
 *   turn binding (core then falls back to its shared field).
 */
export function tedixMcpAITools(
	runtime: AgentMcpRuntime,
	binding?: TedixMcpRuntimeBinding | null,
): ToolSet {
	const tools: ToolSet = {
		...(binding
			? {
					mcp_read_result: tool({
						description:
							"Read or search a retained full MCP tool result by the resultId from its retention notice. Call this built-in tool directly; it is not in the Code Mode catalog and never repeats the provider action. A Code Mode __tedix_result_handle is not a resultId: read it with discover.read_result inside tedix_mcp_code.",
						inputSchema: z.object({
							resultId: z.string().uuid(),
							offset: z.number().int().nonnegative().optional(),
							limit: z.number().int().positive().max(50_000).optional(),
							query: z.string().min(1).optional(),
						}),
						execute: async (args) => runtime.readRetainedResult(binding, args),
					}),
				}
			: {}),
		...(!binding?.toolArgumentConstraints
			? {
					tedix_mcp_code: tool({
						description:
							'Use an uninvoked async arrow function for dependent calls or JavaScript that processes results. For one known callable, prefer tedix_mcp_call_tool. For a single call through this tool, write only async () => await namespace.tool({ literal: "value" }) so it can run directly. For discovery, prefer tedix_mcp_search_tools, or use async () => await discover.search({ query: "connection status", includeParameters: true }) when this is the only tool available. Discovery returns schemas and callable names. Namespace bindings are lexical, not properties of globalThis: never resolve callables through globalThis or eval. Do not shadow a namespace with a local variable (use const result = await connections.some_tool(...), never const connections = await connections.some_tool(...)).',
						inputSchema: z.object({
							code: z
								.string()
								.describe(
									"One uninvoked async arrow function. Single-call example: async () => await discover.search({ query: 'connection status', includeParameters: true }). Use the returned callable and schema for the next call.",
								),
						}),
						execute: async (args, options) =>
							safeExecuteTool(
								runtime,
								"tedix_mcp_code",
								args,
								binding,
								options.abortSignal,
							),
					}),
				}
			: {}),
		tedix_mcp_list_namespaces: tool({
			description:
				"Convenience wrapper around Tedix Unified Code Mode discovery. Prefer tedix_mcp_code when multi-step tool use is needed.",
			inputSchema: z.object({
				includeTools: z
					.boolean()
					.optional()
					.describe("Include tool names for each namespace. Use sparingly."),
			}),
			execute: async (args, options) =>
				safeExecuteTool(
					runtime,
					"tedix_mcp_list_namespaces",
					args,
					binding,
					options.abortSignal,
				),
		}),
		tedix_mcp_search_tools: tool({
			description:
				"Convenience wrapper around discover.search in Tedix Unified Code Mode. Results are metadata only and include callable strings such as cms_tedix.content_list; they are not directly executable objects.",
			inputSchema: z.object({
				query: z
					.string()
					.describe(
						"Search query, usually provider or capability names like cms_tedix, promptwatch, article search, list projects.",
					),
				limit: z
					.number()
					.int()
					.min(1)
					.max(25)
					.optional()
					.describe("Maximum results to return."),
				includeParameters: z
					.boolean()
					.optional()
					.describe("Include parameter schemas for exact calls. More verbose."),
			}),
			execute: async (args, options) =>
				safeExecuteTool(
					runtime,
					"tedix_mcp_search_tools",
					args,
					binding,
					options.abortSignal,
				),
		}),
		tedix_mcp_call_tool: tool({
			description:
				"Default for one known MCP tool call. Use the exact callable and JSON arguments from its parameter schema. For Work Insights or a progress recap, look for work.list_activity with insights {from, until} in UTC. For the six Desktop totals, omit eventTypes and report every insightCards label and count, including zeros. Use insightReportUrl as returned. If insightCountsScope is returned, include its wording when reporting counts and use insightReportUrl as a link when available. If insightReportNotice is returned, explain it, include that link and state no counts. Link each example with its event workItemUrl. For the source commit of a released change, use the event sourceRevision and its url; when missing, say it is not recorded. A limit of 1 still returns the exact totals.",
			inputSchema: z.object({
				callable: z
					.string()
					.describe("Exact callable in namespace.tool format."),
				args: z
					.record(z.string(), z.unknown())
					.optional()
					.describe("JSON arguments for the callable."),
			}),
			execute: async (args, options) =>
				safeExecuteTool(
					runtime,
					"tedix_mcp_call_tool",
					args,
					binding,
					options.abortSignal,
				),
		}),
		mcp_read_resource: tool({
			description:
				"Read any MCP resource by server ID and URI. Use this to load skill:// resources for full instructions, follow cross-references inside a skill, or read templates listed in the guidance summaries (substitute {placeholders} first).",
			inputSchema: z.object({
				server: z
					.string()
					.describe("Connected MCP server ID (serverId from guidance)."),
				uri: z
					.string()
					.describe("Resource URI, e.g. skill://git-workflow/SKILL.md."),
			}),
			execute: async (args, options) =>
				safeExecuteTool(
					runtime,
					"mcp_read_resource",
					args,
					binding,
					options.abortSignal,
				),
		}),
		mcp_complete_argument: tool({
			description:
				"Autocomplete an argument value against a connected MCP server that advertises the completions capability — e.g. resolve a partial session_key/conversationId or artifact path before calling a tool that requires it. Returns candidate values only; pick one deliberately and pass it in the actual call — never guess when several candidates remain (narrow with a longer partial instead).",
			inputSchema: z.object({
				server: z
					.string()
					.describe("Connected MCP server ID (serverId from guidance)."),
				argument: z
					.string()
					.describe("Name of the argument to complete, e.g. session_key."),
				partial: z
					.string()
					.optional()
					.describe("Partial value already known; narrows the candidates."),
				resourceUri: z
					.string()
					.optional()
					.describe(
						"Resource URI template for a ref/resource completion, e.g. repo://{branch}/tree. Takes precedence over prompt.",
					),
				prompt: z
					.string()
					.optional()
					.describe(
						"Prompt name for a ref/prompt completion. Defaults to tool_arguments.",
					),
				context: z
					.record(z.string(), z.string())
					.optional()
					.describe(
						"Sibling argument values that scope the completion, e.g. { tediId: 'tedi_42' }.",
					),
			}),
			execute: async (args, options) =>
				safeExecuteTool(
					runtime,
					"mcp_complete_argument",
					args,
					binding,
					options.abortSignal,
				),
		}),
		mcp_directory_read: tool({
			description:
				"Read direct children of an MCP directory resource by server ID and directory URI. Use this for skill:// directories when a server advertises the Skills extension with directoryRead.",
			inputSchema: z.object({
				server: z
					.string()
					.describe("Connected MCP server ID (serverId from guidance)."),
				uri: z
					.string()
					.describe("Directory resource URI, e.g. skill://git-workflow."),
				cursor: z
					.string()
					.optional()
					.describe("Optional pagination cursor from a prior result."),
			}),
			execute: async (args, options) =>
				safeExecuteTool(
					runtime,
					"mcp_directory_read",
					args,
					binding,
					options.abortSignal,
				),
		}),
	};
	return binding?.toolArgumentConstraints
		? {
				mcp_read_result: tools.mcp_read_result!,
				tedix_mcp_call_tool: tools.tedix_mcp_call_tool!,
			}
		: tools;
}
