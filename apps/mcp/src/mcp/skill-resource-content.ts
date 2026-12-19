import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import type { McpDirectoryReadHandler } from "@tedix/mcp-shared/transport-options";
import { MCP_RESULT_CACHE_HINT_META_KEY } from "@tedix/mcp-shared/transport-post";
import { resourceNotFound } from "./registration/resource-template-helpers";
import { trackResourceRead } from "./resource-read-telemetry";
import type { ServerContext } from "./server-context";
import { SKILL_INDEX_CACHE_HINT } from "./skill-cache";
import {
	computeSkillPath,
	renderSkillMarkdown,
	type SkillDocumentEntry,
} from "./skill-document";
import {
	findSkillResource,
	resolveSkillDirectoryUri,
	resolveSkillFilePath,
} from "./skill-resource-uri";

function skillFileMimeType(filePath: string): string {
	const lower = filePath.toLowerCase();
	if (lower.endsWith(".md")) return "text/markdown";
	if (lower.endsWith(".json")) return "application/json";
	if (lower.endsWith(".yaml") || lower.endsWith(".yml"))
		return "application/yaml";
	if (lower.endsWith(".sh")) return "text/x-shellscript";
	if (lower.endsWith(".py")) return "text/x-python";
	if (lower.endsWith(".js") || lower.endsWith(".ts")) return "text/javascript";
	return "text/plain";
}

function listSkillDirectoryResources(
	skill: SkillDocumentEntry,
	servingAppSlug: string | null,
	directoryPath: string,
): Array<Record<string, unknown>> | null {
	const normalized = directoryPath.replace(/^\/+|\/+$/g, "");
	const prefix = normalized ? `${normalized}/` : "";
	const paths = ["SKILL.md", ...Object.keys(skill.files ?? {})];
	const children = new Map<
		string,
		{ filePath: string; name: string; mimeType: string; directory: boolean }
	>();

	for (const filePath of paths) {
		if (prefix && !filePath.startsWith(prefix)) continue;
		const rest = prefix ? filePath.slice(prefix.length) : filePath;
		if (!rest) continue;
		const [first, ...tail] = rest.split("/");
		if (!first) continue;
		const childPath = prefix ? `${prefix}${first}` : first;
		if (tail.length > 0) {
			children.set(first, {
				filePath: childPath,
				name: first,
				mimeType: "inode/directory",
				directory: true,
			});
			continue;
		}
		if (!children.has(first)) {
			children.set(first, {
				filePath: childPath,
				name: first,
				mimeType: skillFileMimeType(childPath),
				directory: false,
			});
		}
	}
	if (normalized && children.size === 0) return null;
	const root = computeSkillPath(skill, servingAppSlug);
	return [...children.values()]
		.sort((a, b) => {
			if (a.directory !== b.directory) return a.directory ? 1 : -1;
			return a.name.localeCompare(b.name);
		})
		.map((child) => ({
			uri: `skill://${root}/${child.filePath}`,
			name: child.name,
			mimeType: child.mimeType,
		}));
}

export function readSkillMarkdownResource(
	agent: ServerContext,
	skill: SkillDocumentEntry,
	uri: string,
	uuidToToolId: Map<string, string>,
) {
	trackResourceRead(agent, {
		resourceUri: uri,
		resourceType: "skill",
		skillId: skill.id,
		skillTitle: skill.title,
	});

	return {
		contents: [
			{
				uri,
				mimeType: "text/markdown",
				text: renderSkillMarkdown(skill, agent.appSlug ?? null, uuidToToolId),
			},
		],
		// SEP-2549: skill content changes with the index and summary cache.
		_meta: {
			[MCP_RESULT_CACHE_HINT_META_KEY]: SKILL_INDEX_CACHE_HINT,
		},
	};
}

async function readSkillRunArtifact(
	agent: ServerContext,
	skill: SkillDocumentEntry,
	uri: URL,
	filePath: string,
) {
	const stripped = filePath.slice("runs/".length);
	const slash = stripped.indexOf("/");
	if (slash === -1) {
		resourceNotFound(uri, {
			resourceType: "skill",
			filePath,
			expectedTemplate: "runs/{runId}/{path}",
		});
	}
	const runId = stripped.slice(0, slash);
	const artifactPath = stripped.slice(slash + 1);
	try {
		const result = await agent.apiClient.skills.getRunArtifact({
			runId,
			path: artifactPath,
			skillId: skill.id,
		});
		return {
			contents: [
				{
					uri: uri.toString(),
					mimeType: result.mimeType,
					text: result.content ?? "",
				},
			],
		};
	} catch (err) {
		if (
			err &&
			typeof err === "object" &&
			"code" in err &&
			err.code === "NOT_FOUND"
		) {
			resourceNotFound(uri, { resourceType: "skill", filePath });
		}
		throw new ProtocolError(
			ProtocolErrorCode.InternalError,
			"Failed to read skill run artifact",
		);
	}
}

export function createSkillResourceReaders(
	agent: ServerContext,
	skillIndex: ReadonlyMap<string, SkillDocumentEntry>,
	protocolSkillPaths: ReadonlySet<string>,
	uuidToToolId: Map<string, string>,
) {
	const isExposed = (skill: SkillDocumentEntry) =>
		protocolSkillPaths.has(computeSkillPath(skill, agent.appSlug ?? null));

	const readTemplate = async (
		uri: URL,
		variables: Record<string, string | string[]>,
	) => {
		const skillName = String(variables.skill_name ?? "");
		const appSlug = variables.app_slug ? String(variables.app_slug) : null;
		const skill = findSkillResource(
			skillIndex,
			agent.appSlug ?? null,
			skillName,
			appSlug,
		);
		if (!skill) {
			resourceNotFound(uri, { resourceType: "skill", skillName });
		}
		if (!isExposed(skill)) {
			resourceNotFound(uri, {
				resourceType: "skill",
				filePath: "SKILL.md",
				detail: "Skill exceeds the MCP Skills extension resource limits",
			});
		}
		return readSkillMarkdownResource(
			agent,
			skill,
			uri.toString(),
			uuidToToolId,
		);
	};

	const readFile = async (
		uri: URL,
		variables: Record<string, string | string[]>,
	) => {
		const requestedFilePath = String(variables.file_path ?? "");
		if (requestedFilePath === "SKILL.md") return readTemplate(uri, variables);
		const { skillName, appSlug, filePath } = resolveSkillFilePath(
			skillIndex,
			agent.appSlug ?? null,
			String(variables.skill_name ?? ""),
			variables.app_slug ? String(variables.app_slug) : null,
			requestedFilePath,
		);
		const skill = findSkillResource(
			skillIndex,
			agent.appSlug ?? null,
			skillName,
			appSlug,
		);
		// Check skill ownership and exposure before looking up any run artifact.
		if (!skill) {
			resourceNotFound(uri, { resourceType: "skill", skillName, filePath });
		}
		if (!isExposed(skill)) {
			resourceNotFound(uri, {
				resourceType: "skill",
				filePath,
				detail: "Skill exceeds the MCP Skills extension resource limits",
			});
		}
		if (filePath.startsWith("runs/")) {
			return readSkillRunArtifact(agent, skill, uri, filePath);
		}
		const files = skill.files;
		const text =
			files && Object.hasOwn(files, filePath) ? files[filePath] : undefined;
		if (typeof text !== "string") {
			resourceNotFound(uri, { resourceType: "skill", skillName, filePath });
		}
		return {
			contents: [
				{ uri: uri.toString(), mimeType: skillFileMimeType(filePath), text },
			],
			// Stored files share the skill's freshness window. Run artifacts keep
			// the transport default.
			_meta: {
				[MCP_RESULT_CACHE_HINT_META_KEY]: SKILL_INDEX_CACHE_HINT,
			},
		};
	};

	const readDirectory: McpDirectoryReadHandler = ({ uri }) => {
		const { parsed, skill, directoryPath } = resolveSkillDirectoryUri(
			uri,
			skillIndex,
			agent.appSlug ?? null,
		);
		if (!skill || !isExposed(skill)) {
			resourceNotFound(parsed, { resourceType: "skill" });
		}
		const resources = listSkillDirectoryResources(
			skill,
			agent.appSlug ?? null,
			directoryPath,
		);
		if (!resources) throw new Error("Resource is not a directory");
		return { resources };
	};

	return { readTemplate, readFile, readDirectory };
}
