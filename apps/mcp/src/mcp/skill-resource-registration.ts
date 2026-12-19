import { ResourceTemplate } from "@modelcontextprotocol/server";
import type {
	McpCompletionRequest,
	McpCompletionResult,
	McpDirectoryReadHandler,
} from "@tedix/mcp-shared/transport-options";
import { buildSkillCompletionHandler } from "./completions";
import type { ServerContext } from "./server-context";
import {
	computeSkillPath,
	skillToolNames,
	type SkillDocumentEntry,
} from "./skill-document";
import {
	createSkillResourceReaders,
	readSkillMarkdownResource,
} from "./skill-resource-content";
import { toMcpDateTime } from "./utils/datetime";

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
			async () =>
				readSkillMarkdownResource(agent, skill, skillUri, uuidToToolId),
		);

		agent.registeredResources.set(resourceId, registeredResource);
		agent.appResourceIds.add(resourceId);
	}

	const { readTemplate, readFile, readDirectory } = createSkillResourceReaders(
		agent,
		skillIndex,
		protocolSkillPaths,
		uuidToToolId,
	);

	// Register flat resource template: skill://{skill_name}/SKILL.md
	agent.server.registerResource(
		"skill-template",
		new ResourceTemplate("skill://{skill_name}/SKILL.md", { list: undefined }),
		{
			description:
				"Skill procedure by name. URI: skill://{skill_name}/SKILL.md",
		},
		readTemplate,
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
		readTemplate,
	);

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
		readFile,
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
		readFile,
	);

	(
		agent.server as unknown as {
			tedixSkillDirectoryReadHandler?: McpDirectoryReadHandler;
		}
	).tedixSkillDirectoryReadHandler = readDirectory;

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
