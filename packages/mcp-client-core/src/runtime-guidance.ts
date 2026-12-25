import type { McpClientManager } from "./client-manager.js";
import type { TedixMcpToolCallRecord } from "./runtime.js";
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
