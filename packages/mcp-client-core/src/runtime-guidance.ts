import type { McpClientManager } from "./client-manager.js";
import type { TedixMcpToolCallRecord, TedixMcpToolSpec } from "./runtime.js";
import type { McpGuidanceInfo } from "./types.js";

export interface RuntimeGuidanceReadHost {
	readonly manager: Pick<
		McpClientManager,
		"readGuidance" | "readResource" | "readDirectory"
	>;
	ensureSynced(): Promise<void>;
}

export interface RuntimeResourceToolHost {
	readonly manager: Pick<
		McpClientManager,
		"readResource" | "getSkill" | "readDirectory"
	>;
	readonly toolCallLog: TedixMcpToolCallRecord[];
}

const GUIDANCE_CONTEXT_MAX_CHARS = 6_000;

const CODE_MODE_CAPABILITY_PRIMER = [
	"Capability primer: search before concluding a tool is unavailable. Broad phrases are ranked, and search results include matched/unmatched terms plus nearest namespace hints.",
	"Use tedix_mcp_search_tools for provider or capability names, tedix_mcp_list_namespaces only to inspect available namespaces, and tedix_mcp_call_tool for one known namespace.tool(args) call.",
	"For multi-step work, use tedix_mcp_code so discovery, tool calls, filtering, and visual output happen in one audited execution. Its code argument must be one uninvoked async arrow function expression beginning `async () =>`; call tools only by the namespace.tool callable returned by discovery.",
	"Reuse schemas already present in the conversation. In Code Mode, return a compact projection containing only needed facts, stable IDs, completionEvidence, and verification readbacks — never an entire discovery catalog or bulk provider response.",
	"When a Code Mode workflow proves reusable, save or recall muscle memory on the tedi MCP surface instead of rewriting the same JavaScript each turn.",
].join("\n");

function limitText(text: string, maxChars: number): string {
	if (text.length <= maxChars) return text;
	return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

export function getToolSpecs(): TedixMcpToolSpec[] {
	return [
		{
			type: "function",
			function: {
				name: "tedix_mcp_code",
				description:
					"Execute one Tedix Unified Code Mode async function. The code must be an uninvoked `async () => ...` expression. Use discover.search/list_namespaces for metadata, then call the exact returned namespace.tool(args) callable; bare tool names are not globals.",
				parameters: {
					type: "object",
					properties: {
						code: {
							type: "string",
							description:
								"Exactly one uninvoked async arrow function expression beginning `async () =>`. Do not use an IIFE, a bare statement block, or call the arrow yourself. Use namespace-qualified callables only. Example: async () => { await discover.search({ query: 'cms_tedix content_list', includeParameters: true }); return await cms_tedix.content_list({ collection: 'posts', limit: 3 }); }",
						},
					},
					required: ["code"],
					additionalProperties: false,
				},
			},
		},
		{
			type: "function",
			function: {
				name: "tedix_mcp_list_namespaces",
				description:
					"Convenience wrapper around Tedix Unified Code Mode discovery. Prefer tedix_mcp_code when multi-step tool use is needed.",
				parameters: {
					type: "object",
					properties: {
						includeTools: {
							type: "boolean",
							description:
								"Include tool names for each namespace. Use sparingly.",
						},
					},
					additionalProperties: false,
				},
			},
		},
		{
			type: "function",
			function: {
				name: "tedix_mcp_search_tools",
				description:
					"Search the current authorized Tedix tool catalog. Results are metadata only and include callable strings such as cms_tedix.content_list; they are not directly executable objects.",
				parameters: {
					type: "object",
					properties: {
						query: {
							type: "string",
							description:
								"Search query, usually provider or capability names like cms_tedix, promptwatch, article search, list projects.",
						},
						limit: {
							type: "number",
							description: "Maximum results to return.",
						},
						includeParameters: {
							type: "boolean",
							description:
								"Include parameter schemas for exact calls. More verbose.",
						},
					},
					required: ["query"],
					additionalProperties: false,
				},
			},
		},
		{
			type: "function",
			function: {
				name: "tedix_mcp_call_tool",
				description:
					"Convenience wrapper for a single Tedix Unified Code Mode namespace.tool(args) call, for example promptwatch_tedix.list_projects or cms_tedix.search.",
				parameters: {
					type: "object",
					properties: {
						callable: {
							type: "string",
							description: "Exact callable in namespace.tool format.",
						},
						args: {
							type: "object",
							description: "JSON arguments for the callable.",
							additionalProperties: true,
						},
					},
					required: ["callable"],
					additionalProperties: false,
				},
			},
		},
		{
			type: "function",
			function: {
				name: "mcp_get_skill",
				description:
					"On explicit request, fetch one skill's metadata manifest by exact server ID and SKILL.md URI from a server that advertised io.modelcontextprotocol/skills. Returns inert metadata only; it does not fetch skill files or activate instructions.",
				parameters: {
					type: "object",
					properties: {
						server: {
							type: "string",
							description: "Connected MCP server ID.",
						},
						uri: {
							type: "string",
							maxLength: 2048,
							description: "Exact skill SKILL.md URI from this server.",
						},
					},
					required: ["server", "uri"],
					additionalProperties: false,
				},
			},
		},
		{
			type: "function",
			function: {
				name: "mcp_read_resource",
				description:
					"Read any MCP resource by server ID and URI. Use this to load skill:// resources for full instructions, follow cross-references inside a skill, or read templates listed in the guidance summaries (substitute {placeholders} first).",
				parameters: {
					type: "object",
					properties: {
						server: {
							type: "string",
							description: "Connected MCP server ID (serverId from guidance).",
						},
						uri: {
							type: "string",
							description: "Resource URI, e.g. skill://git-workflow/SKILL.md.",
						},
					},
					required: ["server", "uri"],
					additionalProperties: false,
				},
			},
		},
		{
			type: "function",
			function: {
				name: "mcp_directory_read",
				description:
					"Read direct children of an MCP directory resource by server ID and directory URI. Use this for skill:// directories when a server advertises the Skills extension with directoryRead.",
				parameters: {
					type: "object",
					properties: {
						server: {
							type: "string",
							description: "Connected MCP server ID (serverId from guidance).",
						},
						uri: {
							type: "string",
							description: "Directory resource URI, e.g. skill://git-workflow.",
						},
						cursor: {
							type: "string",
							description: "Optional pagination cursor from a prior result.",
						},
					},
					required: ["server", "uri"],
					additionalProperties: false,
				},
			},
		},
		{
			type: "function",
			function: {
				name: "mcp_complete_argument",
				description:
					"Autocomplete an argument value against a connected MCP server that advertises the completions capability — e.g. resolve a partial session_key/conversationId or artifact path before calling a tool that requires it. Returns candidate values only; it never calls the tool. Pick one candidate deliberately and pass it in the actual call — never guess when several candidates remain (narrow with a longer partial instead).",
				parameters: {
					type: "object",
					properties: {
						server: {
							type: "string",
							description: "Connected MCP server ID (serverId from guidance).",
						},
						argument: {
							type: "string",
							description:
								"Name of the argument to complete, e.g. session_key.",
						},
						partial: {
							type: "string",
							description:
								"Partial value already known; narrows the candidates.",
						},
						resourceUri: {
							type: "string",
							description:
								"Resource URI template for a ref/resource completion, e.g. repo://{branch}/tree. Takes precedence over prompt.",
						},
						prompt: {
							type: "string",
							description:
								"Prompt name for a ref/prompt completion. Defaults to tool_arguments.",
						},
						context: {
							type: "object",
							description:
								"Sibling argument values (strings) that scope the completion, e.g. { tediId: 'tedi_42' }.",
							additionalProperties: { type: "string" },
						},
					},
					required: ["server", "argument"],
					additionalProperties: false,
				},
			},
		},
	];
}

export function getSystemInstructions(): string {
	return [
		"You can use Tedix MCP tools through Tedix Unified Code Mode.",
		CODE_MODE_CAPABILITY_PRIMER,
		"The primary tool is tedix_mcp_code. Its code argument MUST be exactly one uninvoked async arrow function expression beginning `async () =>`. Never submit an IIFE, a statement block, or invoke the arrow yourself. Use discover.search/list_namespaces inside it, then call the exact namespace.tool(args) callable returned by discovery; bare tool names such as exec are not globals.",
		"Current Code Mode API (use this if stored workspace recipes disagree): discover.search({ query, limit, includeParameters: true }) returns an array of metadata objects, not a search.results envelope. Inspect the returned callable and parameter schema before a subsequent invocation; never guess argument names.",
		"Call the exact namespace.tool(args) directly, or pass its callable string and schema-matched args to tedix_mcp_call_tool. Namespaces are lexical bindings, not globalThis properties. Never use eval or Function to resolve callable strings: the sandbox prohibits code generation from strings.",
		"Important: discover.list_namespaces() returns an object keyed by namespace, not an array. Use Object.keys/Object.entries; do not call .filter/.map on the object itself.",
		"Correct complete Code Mode argument: async () => { await discover.search({ query: 'cms_tedix content_list', includeParameters: true }); return await cms_tedix.content_list({ collection: 'posts', limit: 3 }); }",
		"When one exact callable and its arguments are already known, prefer tedix_mcp_call_tool instead of writing Code Mode.",
		"The tedix_mcp_list_namespaces, tedix_mcp_search_tools, and tedix_mcp_call_tool tools are convenience wrappers for simple one-step cases.",
		"Never claim you used an MCP tool unless a tedix_mcp_* call succeeded.",
		"If a tool is missing or errors, report the exact tool error instead of inventing data.",
	].join("\n");
}

/**
 * Per-turn MCP guidance context for the Agent runtime's progressive disclosure.
 * Lists each connected server's skill/guide/policy summaries plus skill://
 * resource templates; callers inject the returned block into the system
 * prompt every turn. Returns undefined when no servers are connected.
 */
export function buildGuidanceContext(
	manager: Pick<
		McpClientManager,
		| "listConnections"
		| "listTools"
		| "listPrompts"
		| "listGuidanceResources"
		| "listResourceTemplates"
		| "serverSupportsCompletions"
	>,
): string | undefined {
	const connections = manager.listConnections();
	if (connections.length === 0) return undefined;

	const lines: string[] = [
		"Discover assigned Tedix MCP tools through Code Mode or the discovery wrappers, then invoke the returned namespace-qualified callables.",
		// CODE_MODE_CAPABILITY_PRIMER intentionally omitted here: this block is
		// only ever appended after getSystemInstructions()'s base (which already
		// carries the primer), so repeating it doubled the primer on every
		// MCP-connected turn. Single authoritative copy lives in the base above.
		"Guidance uses progressive disclosure: review the concise summaries below and call mcp_read_resource with the listed server and uri only when you need the full instructions.",
		"Skill resource templates (skill:// URIs with {placeholders}) are listed per server. To read one, substitute the placeholder and call mcp_read_resource with the resulting URI.",
	];

	for (const conn of connections) {
		const toolCount = manager.listTools(conn.serverId).length;
		const promptCount = manager.listPrompts(conn.serverId).length;
		const guidance = manager.listGuidanceResources(conn.serverId);
		const templates = manager.listResourceTemplates(conn.serverId);
		const completions = manager.serverSupportsCompletions(conn.serverId)
			? " Supports mcp_complete_argument (argument autocompletion)."
			: "";
		lines.push(
			`Server ${conn.serverId}: ${toolCount} tool(s), ${promptCount} prompt(s), ${templates.length} resource template(s), ${guidance.length} guidance resource(s).${completions}`,
		);
		for (const item of guidance) {
			lines.push(
				`- ${item.kind} ${item.name ?? item.uri}: ${item.summary} (read with mcp_read_resource ${JSON.stringify({ server: conn.serverId, uri: item.uri })})`,
			);
		}
		for (const tmpl of templates) {
			if (!tmpl.uriTemplate.startsWith("skill://")) continue;
			const label = tmpl.title ?? tmpl.name ?? tmpl.uriTemplate;
			const desc = tmpl.description ? `: ${tmpl.description}` : "";
			lines.push(`- template ${label}${desc} → ${tmpl.uriTemplate}`);
		}
	}

	return limitText(lines.join("\n"), GUIDANCE_CONTEXT_MAX_CHARS);
}

/**
 * Connected guidance resources (skill/guide/policy summaries) across all
 * servers, used for guidance summaries and runtime traces.
 */
export function listGuidanceResources(
	manager: Pick<McpClientManager, "listGuidanceResources">,
): McpGuidanceInfo[] {
	return manager.listGuidanceResources();
}

/**
 * Read the full text of one guidance resource (e.g. a skill:// SKILL.md),
 * returning the latest parsed metadata alongside the body.
 */
export async function readGuidance(
	host: RuntimeGuidanceReadHost,
	serverId: string,
	uri: string,
): Promise<{ text: string; guidance: McpGuidanceInfo }> {
	await host.ensureSynced();
	return host.manager.readGuidance(serverId, uri);
}

/**
 * Read any MCP resource by server + URI. Backs the isolate `mcp_read_resource`
 * tool so the model can follow skill:// cross-references and templates.
 */
export async function readResource(
	host: RuntimeGuidanceReadHost,
	serverId: string,
	uri: string,
): Promise<unknown> {
	await host.ensureSynced();
	return host.manager.readResource(serverId, uri);
}

/**
 * Read direct children of an MCP directory resource. This exposes the Skills
 * extension's optional `resources/directory/read` method to tedis.
 */
export async function readDirectory(
	host: RuntimeGuidanceReadHost,
	serverId: string,
	uri: string,
	cursor?: string,
): Promise<unknown> {
	await host.ensureSynced();
	return host.manager.readDirectory(serverId, uri, cursor);
}

export async function readResourceTool(
	host: RuntimeResourceToolHost,
	args: Record<string, unknown>,
): Promise<unknown> {
	const server = String(args.server ?? "").trim();
	const uri = String(args.uri ?? "").trim();
	if (!server) throw new Error("server is required");
	if (!uri) throw new Error("uri is required");
	const result = await host.manager.readResource(server, uri);
	host.toolCallLog.push({
		name: "mcp_read_resource",
		args: { server, uri },
		ok: true,
		serverId: server,
	});
	return result;
}

export async function getSkillTool(
	host: RuntimeResourceToolHost,
	args: Record<string, unknown>,
): Promise<unknown> {
	const server = String(args.server ?? "").trim();
	const uri = typeof args.uri === "string" ? args.uri : "";
	if (!server) throw new Error("server is required");
	if (!uri) throw new Error("uri is required");
	const result = await host.manager.getSkill(server, uri);
	host.toolCallLog.push({
		name: "mcp_get_skill",
		args: { server, uri },
		ok: true,
		serverId: server,
	});
	return result;
}

export async function readDirectoryTool(
	host: RuntimeResourceToolHost,
	args: Record<string, unknown>,
): Promise<unknown> {
	const server = String(args.server ?? "").trim();
	const uri = String(args.uri ?? "").trim();
	const cursor = typeof args.cursor === "string" ? args.cursor : undefined;
	if (!server) throw new Error("server is required");
	if (!uri) throw new Error("uri is required");
	const result = await host.manager.readDirectory(server, uri, cursor);
	host.toolCallLog.push({
		name: "mcp_directory_read",
		args: { server, uri, ...(cursor === undefined ? {} : { cursor }) },
		ok: true,
		serverId: server,
	});
	return result;
}
