import {
	ProtocolError,
	ProtocolErrorCode,
	ResourceTemplate,
} from "@modelcontextprotocol/server";
import type {
	McpCompletionRequest,
	McpCompletionResult,
	McpDirectoryReadHandler,
} from "@tedix/mcp-shared/transport-options";
import { MCP_RESULT_CACHE_HINT_META_KEY } from "@tedix/mcp-shared/transport-post";
import { buildSkillCompletionHandler } from "./completions";
import { resourceNotFound } from "./registration/resource-template-helpers";
import { trackResourceRead } from "./resource-read-telemetry";
import type { ServerContext } from "./server-context";
import { SKILL_INDEX_CACHE_HINT } from "./skill-cache";
import {
	computeSkillPath,
	renderSkillMarkdown,
	skillToolNames,
	type SkillDocumentEntry,
} from "./skill-document";
import { toMcpDateTime } from "./utils/datetime";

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
	agent: ServerContext,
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
	const root = computeSkillPath(skill, agent.appSlug ?? null);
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

export function registerSkillResources(
	agent: ServerContext,
	skillIndex: ReadonlyMap<string, SkillDocumentEntry>,
	protocolSkillPaths: ReadonlySet<string>,
	uuidToToolId: Map<string, string>,
): void {
	// Register skill:// resources (MCP ext-skills WG convention)
	for (const [, skill] of skillIndex) {
		const skillSlug = skill.slug ?? skill.id;
		const skillPath = computeSkillPath(skill, agent.appSlug ?? null);
		if (!protocolSkillPaths.has(skillPath)) continue;
		const resourceId = `skill:${skillPath}`;
		const skillUri = `skill://${skillPath}/SKILL.md`;
		const skillAudience = skill.audience ?? ["assistant"];
		const resourceName = skill.appSlugOverride
			? `${skill.appSlugOverride}/${skillSlug}`
			: skillSlug;

		if (agent.registeredResources.has(resourceId)) continue;

		// SEP: name SHOULD be from frontmatter name (= slug), description from frontmatter description
		const registeredResource = agent.server.registerResource(
			resourceName,
			skillUri,
			{
				description: skill.description || skill.summary || skill.title,
				mimeType: "text/markdown",
				// MCP spec 2025-11-25: audience / priority / lastModified live at top-level.
				annotations: {
					audience: skillAudience.filter(
						(a): a is "user" | "assistant" => a === "user" || a === "assistant",
					),
					priority: 1.0,
					lastModified: toMcpDateTime(skill.updatedAt ?? skill.createdAt),
				},
				// Custom (non-spec) fields stay under _meta with the
				// io.tedix/ prefix per SEP-2640 § _meta key-name format.
				_meta: {
					"io.tedix/frontmatter": {
						version: skill.revision,
						tags: skill.tags ?? [],
						tools: skillToolNames(skill, uuidToToolId),
						audience: skillAudience,
						provenance: `${agent.appSlug ?? "tedix"}.mcp.tedix.dev`,
					},
					"io.tedix/version": skill.revision,
					"io.tedix/tags": skill.tags,
					"io.tedix/toolIds": skill.toolIds,
					"io.tedix/successCount": skill.successCount,
					"io.tedix/size": new TextEncoder().encode(skill.content).length,
					"io.tedix/provenance": {
						source: "d1",
						skillId: skill.id,
						serverUrl: `https://${agent.appSlug ?? "tedix"}.mcp.tedix.dev`,
					},
				},
			},
			async () => {
				trackResourceRead(agent, {
					resourceUri: skillUri,
					resourceType: "skill",
					skillId: skill.id,
					skillTitle: skill.title,
				});

				return {
					contents: [
						{
							uri: skillUri,
							mimeType: "text/markdown",
							text: renderSkillMarkdown(
								skill,
								agent.appSlug ?? null,
								uuidToToolId,
							),
						},
					],
					// SEP-2549: skill content changes on skill mutations — same
					// freshness window as the index/skill-summary cache
					// (consumed + stripped by the transport).
					_meta: {
						[MCP_RESULT_CACHE_HINT_META_KEY]: SKILL_INDEX_CACHE_HINT,
					},
				};
			},
		);

		agent.registeredResources.set(resourceId, registeredResource);
		agent.appResourceIds.add(resourceId);
	}

	// Shared handler for skill:// resource templates
	const handleSkillTemplate = async (
		uri: URL,
		variables: Record<string, string | string[]>,
	) => {
		const skillName = String(variables.skill_name ?? "");
		const appSlug = variables.app_slug ? String(variables.app_slug) : null;
		const skill = Array.from(skillIndex.values()).find(
			(s) =>
				(s.slug ?? s.id) === skillName &&
				(!appSlug ||
					s.appSlugOverride === appSlug ||
					(!s.appSlugOverride && agent.appSlug === appSlug)),
		);

		if (!skill) {
			resourceNotFound(uri, { resourceType: "skill", skillName });
		}
		if (
			!protocolSkillPaths.has(computeSkillPath(skill, agent.appSlug ?? null))
		) {
			resourceNotFound(uri, {
				resourceType: "skill",
				filePath: "SKILL.md",
				detail: "Skill exceeds the MCP Skills extension resource limits",
			});
		}

		trackResourceRead(agent, {
			resourceUri: uri.toString(),
			resourceType: "skill",
			skillId: skill.id,
			skillTitle: skill.title,
		});

		return {
			contents: [
				{
					uri: uri.toString(),
					mimeType: "text/markdown",
					text: renderSkillMarkdown(skill, agent.appSlug ?? null, uuidToToolId),
				},
			],
			// SEP-2549: same freshness window as the registered SKILL.md
			// resources above (consumed + stripped by the transport).
			_meta: {
				[MCP_RESULT_CACHE_HINT_META_KEY]: SKILL_INDEX_CACHE_HINT,
			},
		};
	};

	// Folder-style skills handler — serves any file in the skill directory.
	// SEP-2640 directory model: each file in the skill directory is addressable
	// at skill://<skill-path>/{+filePath}. SKILL.md routes to the existing handler;
	// other paths look up `skill.files[filePath]` from D1.
	const handleSkillFile = async (
		uri: URL,
		variables: Record<string, string | string[]>,
	) => {
		let filePath = String(variables.file_path ?? "");
		let skillName = String(variables.skill_name ?? "");
		let appSlug = variables.app_slug ? String(variables.app_slug) : null;
		// Canonical SKILL.md → reuse the markdown frontmatter handler.
		if (filePath === "SKILL.md") return handleSkillTemplate(uri, variables);
		// Defensive: if the flat template matched but `skill_name` is actually an
		// app slug (because the SDK routed an app-scoped URI to the flat template),
		// re-split — first segment becomes app_slug, second becomes skill_name,
		// remainder becomes file_path.
		if (!appSlug) {
			const directHit = Array.from(skillIndex.values()).find(
				(s) => (s.slug ?? s.id) === skillName,
			);
			if (!directHit && filePath.includes("/")) {
				const slash = filePath.indexOf("/");
				const candidateSkill = filePath.slice(0, slash);
				const candidateRest = filePath.slice(slash + 1);
				const recovered = Array.from(skillIndex.values()).find(
					(s) =>
						(s.slug ?? s.id) === candidateSkill &&
						s.appSlugOverride === skillName,
				);
				if (recovered) {
					appSlug = skillName;
					skillName = candidateSkill;
					filePath = candidateRest;
				}
			}
		} else if (
			!Array.from(skillIndex.values()).some(
				(s) =>
					(s.slug ?? s.id) === skillName &&
					(s.appSlugOverride === appSlug ||
						(!s.appSlugOverride && agent.appSlug === appSlug)),
			)
		) {
			// A flat skill's nested file (skill://<skill>/scripts/workflow.ts)
			// also matches the app-scoped template, which reads it as app
			// <skill>, skill "scripts". Re-join it when no app-scoped skill
			// owns that path but a flat skill named <app_slug> does.
			const flat = Array.from(skillIndex.values()).find(
				(s) =>
					(s.slug ?? s.id) === appSlug &&
					computeSkillPath(s, agent.appSlug ?? null) === appSlug,
			);
			if (flat) {
				filePath = `${skillName}/${filePath}`;
				skillName = appSlug;
				appSlug = null;
			}
		}
		const skill = Array.from(skillIndex.values()).find(
			(s) =>
				(s.slug ?? s.id) === skillName &&
				(!appSlug ||
					s.appSlugOverride === appSlug ||
					(!s.appSlugOverride && agent.appSlug === appSlug)),
		);
		// Skill-existence + ownership check first. If the requested skill
		// doesn't exist (or doesn't belong to this app), fail with
		// resource_not_found *before* branching into the runs/ subtree —
		// otherwise an attacker could probe `skill://nonexistent/runs/{anyId}/...`
		// and learn whether a run id maps to *some* skill on the platform via timing.
		if (!skill) {
			resourceNotFound(uri, { resourceType: "skill", skillName, filePath });
		}
		if (
			!protocolSkillPaths.has(computeSkillPath(skill, agent.appSlug ?? null))
		) {
			resourceNotFound(uri, {
				resourceType: "skill",
				filePath,
				detail: "Skill exceeds the MCP Skills extension resource limits",
			});
		}
		// runs/{runId}/... paths are dynamic execution artifacts backed by
		// the `skill_run_artifacts` D1 table (+ R2 for spilled payloads).
		// We route through apps/api's `skills.getRunArtifact` procedure
		// rather than touching D1/R2 directly — apps/mcp is the protocol
		// edge, all data fetches go through apps/api.
		if (filePath.startsWith("runs/")) {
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
			// SEP-2549: skill directory files mutate with the skill row — same
			// freshness window as SKILL.md/index reads. The dynamic runs/ branch
			// above deliberately keeps the transport default.
			_meta: {
				[MCP_RESULT_CACHE_HINT_META_KEY]: SKILL_INDEX_CACHE_HINT,
			},
		};
	};

	// Register flat resource template: skill://{skill_name}/SKILL.md
	agent.server.registerResource(
		"skill-template",
		new ResourceTemplate("skill://{skill_name}/SKILL.md", { list: undefined }),
		{
			description:
				"Skill procedure by name. URI: skill://{skill_name}/SKILL.md",
		},
		handleSkillTemplate,
	);

	// Register hierarchical resource template: skill://{app_slug}/{skill_name}/SKILL.md
	agent.server.registerResource(
		"skill-template-app",
		new ResourceTemplate("skill://{app_slug}/{skill_name}/SKILL.md", {
			list: undefined,
		}),
		{
			description:
				"App-scoped skill procedure. URI: skill://{app_slug}/{skill_name}/SKILL.md",
		},
		handleSkillTemplate,
	);

	// SEP-2640 directory model: skill://{skill_name}/{+file_path} serves any file
	// within the skill directory. SKILL.md is canonical; other files come from
	// skill.files (D1 JSON column). This unlocks references/, scripts/, etc.
	// Register app-scoped first so the SDK prefers the more-specific template
	// when both match (e.g. skill://firecrawl-tedix/single-page/.../example.md).
	agent.server.registerResource(
		"skill-file-app",
		new ResourceTemplate("skill://{app_slug}/{skill_name}/{+file_path}", {
			list: undefined,
		}),
		{
			description: "Any file within an app-scoped skill directory.",
		},
		handleSkillFile,
	);
	agent.server.registerResource(
		"skill-file",
		new ResourceTemplate("skill://{skill_name}/{+file_path}", {
			list: undefined,
		}),
		{
			description:
				"Any file within a skill directory (SEP-2640 directory model).",
		},
		handleSkillFile,
	);

	const directoryReadHandler: McpDirectoryReadHandler = ({ uri }) => {
		let parsed: URL;
		try {
			parsed = new URL(uri);
		} catch {
			throw new Error("Invalid URI");
		}
		if (parsed.protocol !== "skill:") {
			throw new Error("Only skill:// directory URIs are supported");
		}
		const segments = [
			parsed.hostname,
			...parsed.pathname.split("/").filter(Boolean),
		].filter(Boolean);
		if (segments.length < 1 || segments[0] === "index.json") {
			throw new Error("Skill directory URI must include a skill name");
		}
		if (segments.at(-1) === "SKILL.md") {
			throw new Error("Skill directory URI must identify a directory");
		}

		let decodedSegments: string[];
		try {
			decodedSegments = segments.map(decodeURIComponent);
		} catch {
			throw new Error("Invalid URI");
		}

		const [first, second] = decodedSegments;
		let directoryDepth = 1;
		let skill: SkillDocumentEntry | undefined;
		if (second !== undefined) {
			skill = Array.from(skillIndex.values()).find(
				(s) =>
					(s.slug ?? s.id) === second &&
					(s.appSlugOverride ?? agent.appSlug) === first,
			);
			if (skill) directoryDepth = 2;
		}
		skill ??= Array.from(skillIndex.values()).find(
			(s) =>
				(s.slug ?? s.id) === first &&
				(!s.appSlugOverride || s.appSlugOverride === agent.appSlug),
		);
		if (
			!skill ||
			!protocolSkillPaths.has(computeSkillPath(skill, agent.appSlug ?? null))
		) {
			resourceNotFound(parsed, { resourceType: "skill" });
		}

		const directoryPath = decodedSegments.slice(directoryDepth).join("/");
		const resources = listSkillDirectoryResources(skill, agent, directoryPath);
		if (!resources) throw new Error("Resource is not a directory");
		return { resources };
	};
	(
		agent.server as unknown as {
			tedixSkillDirectoryReadHandler?: McpDirectoryReadHandler;
		}
	).tedixSkillDirectoryReadHandler = directoryReadHandler;

	// SEP-2640: candidates for skill:// resource-template variable
	// completion (`skill_name` / `app_slug`), derived from the registered skill
	// paths so hosts can autocomplete a skill before reading its resource.
	const skillNameCandidates = new Set<string>();
	const appSlugCandidates = new Set<string>();
	for (const skill of skillIndex.values()) {
		const skillPath = computeSkillPath(skill, agent.appSlug ?? null);
		if (!protocolSkillPaths.has(skillPath)) continue;
		const segments = skillPath.split("/");
		const skillName = segments[segments.length - 1];
		if (skillName) skillNameCandidates.add(skillName);
		if (segments.length > 1 && segments[0]) appSlugCandidates.add(segments[0]);
	}
	// SEP-2640: expose skill-template variable completion; index.ts merges
	// it into the surface's completion handler and advertises `completions`.
	(
		agent.server as unknown as {
			tedixSkillCompletionHandler?: (
				input: McpCompletionRequest,
			) => McpCompletionResult | null;
		}
	).tedixSkillCompletionHandler = buildSkillCompletionHandler({
		skillNames: [...skillNameCandidates],
		appSlugs: [...appSlugCandidates],
	});
}
