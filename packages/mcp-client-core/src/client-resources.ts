import {
	GetSkillResultSchema,
	ListSkillsResultSchema,
	MCP_SKILLS_EXTENSION,
	type McpSkillEntry,
} from "@tedix/mcp-shared/skills";
import { collectBoundedMcpList } from "@tedix/mcp-shared/bounded-list";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { executeWithAuthRecovery } from "./client-auth";
import type {
	McpClientManager,
	McpCompletionRef,
	McpCompletionResult,
} from "./client-manager";
import type { ConnectionSnapshot, ManagedConnection } from "./connections";
import { guidanceNameFromUri, readGuidanceResult } from "./guidance";
import {
	resolveAdvertisedSkill,
	verifySkillResourceRead,
} from "./skill-verification";
import type {
	McpGuidanceInfo,
	McpPromptInfo,
	McpResourceInfo,
	McpResourceTemplateInfo,
	McpToolInfo,
} from "./types";

function connectionSupportsDirectoryRead(conn: ConnectionSnapshot): boolean {
	return Boolean(conn.extensions[MCP_SKILLS_EXTENSION]?.directoryRead);
}

function connectionSupportsSkills(conn: ConnectionSnapshot): boolean {
	return Object.hasOwn(conn.extensions, MCP_SKILLS_EXTENSION);
}

export function listTools(
	manager: McpClientManager,
	serverId?: string,
): McpToolInfo[] {
	if (serverId) {
		const conn = manager.connections.get(serverId);
		if (!conn) throw new Error(`Connection "${serverId}" not found.`);
		return conn.tools;
	}
	return [...manager.connections.values()].flatMap(
		(connection) => connection.tools,
	);
}

export function listResources(
	manager: McpClientManager,
	serverId?: string,
): McpResourceInfo[] {
	if (serverId) {
		const conn = manager.connections.get(serverId);
		if (!conn) throw new Error(`Connection "${serverId}" not found.`);
		return conn.resources;
	}
	return [...manager.connections.values()].flatMap(
		(connection) => connection.resources,
	);
}

export function listResourceTemplates(
	manager: McpClientManager,
	serverId?: string,
): McpResourceTemplateInfo[] {
	if (serverId) {
		const conn = manager.connections.get(serverId);
		if (!conn) throw new Error(`Connection "${serverId}" not found.`);
		return conn.resourceTemplates;
	}
	return [...manager.connections.values()].flatMap(
		(connection) => connection.resourceTemplates,
	);
}

export async function readResource(
	manager: McpClientManager,
	serverId: string,
	uri: string,
): Promise<unknown> {
	return executeWithAuthRecovery(manager, serverId, async (conn) =>
		readResourceOnConnection(manager, conn, uri),
	);
}

/**
 * Fetch the manifest for exactly one Skills-extension URI. This is an
 * explicit, on-demand metadata read; it does not read the skill's resource
 * contents or activate its instructions.
 */
export async function getSkill(
	manager: McpClientManager,
	serverId: string,
	uri: string,
): Promise<unknown> {
	const normalizedUri = uri.trim();
	if (!normalizedUri || normalizedUri !== uri || normalizedUri.length > 2_048)
		throw new Error(
			"uri must be a non-empty exact MCP skill URI (max 2048 characters)",
		);
	return executeWithAuthRecovery(manager, serverId, async (conn) => {
		if (!connectionSupportsSkills(conn)) {
			throw new Error(
				`MCP skills/get unavailable: server "${serverId}" did not declare ${MCP_SKILLS_EXTENSION}`,
			);
		}
		const raw =
			conn.mode === "sdk"
				? await conn.client.request(
						{ method: "skills/get", params: { uri: normalizedUri } },
						GetSkillResultSchema,
					)
				: await manager.rawMcpPost(conn.config, "skills/get", {
						uri: normalizedUri,
					});
		const parsed = GetSkillResultSchema.parse(raw);
		if (parsed.skill.uri !== normalizedUri)
			throw new Error(
				`MCP skills/get returned URI "${parsed.skill.uri}" for requested URI "${normalizedUri}"`,
			);
		const encoded = JSON.stringify(parsed);
		if (new TextEncoder().encode(encoded).byteLength > 1_048_576)
			throw new Error(
				"MCP skills/get response exceeds the 1 MiB metadata limit",
			);
		return parsed;
	});
}

/**
 * Whether a connected server declared the skills extension's `directoryRead`
 * capability (via `server/discover` for stateless connections, or the legacy
 * `initialize` capabilities for SDK connections). A conformant client MUST
 * NOT call `resources/directory/read` against a server that did not.
 */
export function serverSupportsDirectoryRead(
	manager: McpClientManager,
	serverId: string,
): boolean {
	const conn = manager.connections.get(serverId);
	return conn ? connectionSupportsDirectoryRead(conn) : false;
}

export async function readDirectory(
	manager: McpClientManager,
	serverId: string,
	uri: string,
	cursor?: string,
): Promise<unknown> {
	return executeWithAuthRecovery(manager, serverId, async (conn) => {
		if (!connectionSupportsDirectoryRead(conn)) {
			// Undeclared capability: skip the round-trip and surface the same
			// method-not-found error a non-implementing server would return, so
			// callers take their existing directory-read failure path.
			throw new Error(
				`MCP resources/directory/read error: ${JSON.stringify({
					code: -32601,
					message:
						"Server did not declare the skills extension directoryRead capability",
				})}`,
			);
		}
		return manager.rawMcpPost(conn.config, "resources/directory/read", {
			uri,
			...(cursor === undefined ? {} : { cursor }),
		});
	});
}

async function readResourceOnConnection(
	manager: McpClientManager,
	conn: ManagedConnection,
	uri: string,
): Promise<unknown> {
	const skill = resolveAdvertisedSkill(conn.skills ?? [], uri);
	let result: unknown;
	if (conn.mode === "stateless") {
		result = await manager.rawMcpPost(conn.config, "resources/read", { uri });
	} else {
		try {
			result = await conn.client.readResource({ uri });
		} catch {
			result = await manager.rawMcpPost(conn.config, "resources/read", { uri });
		}
	}
	if (skill) await verifySkillResourceRead(skill, uri, result);
	return result;
}

export function listPrompts(
	manager: McpClientManager,
	serverId?: string,
): McpPromptInfo[] {
	if (serverId) {
		const conn = manager.connections.get(serverId);
		if (!conn) throw new Error(`Connection "${serverId}" not found.`);
		return conn.prompts;
	}
	return [...manager.connections.values()].flatMap(
		(connection) => connection.prompts,
	);
}

export async function getPrompt(
	manager: McpClientManager,
	serverId: string,
	name: string,
	args?: Record<string, string>,
): Promise<unknown> {
	return executeWithAuthRecovery(manager, serverId, async (conn) => {
		if (conn.mode === "stateless") {
			return manager.rawMcpPost(conn.config, "prompts/get", {
				name,
				...(args ? { arguments: args } : {}),
			});
		}
		try {
			return await conn.client.getPrompt({
				name,
				...(args ? { arguments: args } : {}),
			});
		} catch {
			return manager.rawMcpPost(conn.config, "prompts/get", {
				name,
				...(args ? { arguments: args } : {}),
			});
		}
	});
}

/**
 * Whether a connected server advertised the 2026-07-28 `completions`
 * capability (via `server/discover` for stateless connections, or the SDK
 * `initialize` capabilities for SDK connections). Lets a caller skip
 * `complete()` on servers that cannot autocomplete.
 */
export function serverSupportsCompletions(
	manager: McpClientManager,
	serverId: string,
): boolean {
	const conn = manager.connections.get(serverId);
	return Boolean(conn?.info.capabilities?.completions);
}

/**
 * MCP 2026-07-28 autocomplete. Sends `completion/complete` to resolve
 * suggestions for a prompt argument (`ref/prompt`) or a resource URI-template
 * variable (`ref/resource`). Stateless connections always raw-POST so the
 * modern binding headers + `_meta` are emitted; SDK connections try the live
 * client first and fall back to raw POST on failure, same as
 * `readResourceOnConnection`/`getPrompt`. Returns the server's
 * `{ completion: { values, total?, hasMore? } }` result.
 */
export async function complete(
	manager: McpClientManager,
	serverId: string,
	ref: McpCompletionRef,
	argument: { name: string; value: string },
	context?: { arguments?: Record<string, string> },
): Promise<McpCompletionResult> {
	return executeWithAuthRecovery(manager, serverId, async (conn) => {
		const params = { ref, argument, ...(context ? { context } : {}) };
		const result =
			conn.mode === "stateless"
				? await manager.rawMcpPost(conn.config, "completion/complete", params)
				: await conn.client
						.complete(params)
						.catch(() =>
							manager.rawMcpPost(conn.config, "completion/complete", params),
						);
		const completion =
			isRecord(result) && isRecord(result.completion) ? result.completion : {};
		const values = Array.isArray(completion.values)
			? completion.values.filter((v): v is string => typeof v === "string")
			: [];
		const out: McpCompletionResult = { values };
		if (typeof completion.total === "number") out.total = completion.total;
		if (typeof completion.hasMore === "boolean")
			out.hasMore = completion.hasMore;
		return out;
	});
}

export function listGuidanceResources(
	manager: McpClientManager,
	serverId?: string,
): McpGuidanceInfo[] {
	if (serverId) {
		const conn = manager.connections.get(serverId);
		if (!conn) throw new Error(`Connection "${serverId}" not found.`);
		return conn.guidance;
	}
	return [...manager.connections.values()].flatMap(
		(connection) => connection.guidance,
	);
}

export async function readGuidance(
	manager: McpClientManager,
	serverId: string,
	uri: string,
): Promise<{ text: string; guidance: McpGuidanceInfo }> {
	return executeWithAuthRecovery(manager, serverId, async (conn) => {
		const result = await readResourceOnConnection(manager, conn, uri);
		return readGuidanceResult(
			conn,
			serverId,
			uri,
			result,
			manager.guidanceMaxChars,
			manager.guidanceSummaryMaxChars,
		);
	});
}

/** Merge native Skills extension discovery into the ordinary resource set. */
export async function mergeSkillIndex(
	manager: McpClientManager,
	conn: ManagedConnection,
	serverId: string,
	// Operate on caller-supplied "next" arrays so refreshConnection can
	// build the full snapshot off-side and swap atomically. Mutating
	// `conn.resources` directly here would briefly reveal a partial state.
	resources: McpResourceInfo[],
): Promise<McpSkillEntry[]> {
	if (!conn.extensions[MCP_SKILLS_EXTENSION]) return [];
	let entries: McpSkillEntry[];
	try {
		const collected = await collectBoundedMcpList<McpSkillEntry>(
			async (cursor) => {
				const params = cursor === undefined ? {} : { cursor };
				const raw =
					conn.mode === "sdk"
						? await conn.client.request(
								{ method: "skills/list", params },
								ListSkillsResultSchema,
							)
						: await manager.rawMcpPost(conn.config, "skills/list", params);
				const page = ListSkillsResultSchema.parse(raw);
				return { items: page.skills, nextCursor: page.nextCursor };
			},
		);
		if (collected.truncated) throw new Error("MCP skill index is incomplete");
		entries = collected.items;
		if (new Set(entries.map((entry) => entry.uri)).size !== entries.length)
			throw new Error("MCP skill index contains duplicate URIs");
	} catch {
		// Keep guidance and its last advertised integrity boundary together.
		entries = conn.skills ?? [];
	}
	const known = new Map(resources.map((resource) => [resource.uri, resource]));
	for (const entry of entries) {
		const audience = Array.isArray(entry.frontmatter.audience)
			? entry.frontmatter.audience.filter(
					(value): value is string => typeof value === "string",
				)
			: undefined;
		const existing = known.get(entry.uri);
		const projected: McpResourceInfo = {
			serverId,
			uri: entry.uri,
			name:
				typeof entry.frontmatter.name === "string"
					? entry.frontmatter.name
					: guidanceNameFromUri(entry.uri),
			description:
				typeof entry.frontmatter.description === "string"
					? entry.frontmatter.description
					: undefined,
			mimeType: "text/markdown",
			annotations: {
				...(existing?.annotations ?? {}),
				...(audience?.length ? { audience } : {}),
				...(entry.resources ? { resources: entry.resources } : {}),
			},
		};
		if (existing) Object.assign(existing, projected);
		else {
			resources.push(projected);
			known.set(entry.uri, projected);
		}
	}
	return entries;
}
