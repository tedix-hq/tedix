import * as z from "zod";
import {
	type ToolCallback,
	wrapToolCallTelemetry,
} from "./middleware/telemetry";
import { trackResourceRead } from "./resource-read-telemetry";
import type { ServerContext } from "./server-context";
import {
	computeSkillPath,
	renderSkillMarkdown,
	type SkillDocumentEntry,
} from "./skill-document";

export function registerSkillTools(
	agent: ServerContext,
	skillIndex: ReadonlyMap<string, SkillDocumentEntry>,
	protocolSkillPaths: ReadonlySet<string>,
	uuidToToolId: Map<string, string>,
	toolIdToUuid: ReadonlyMap<string, string>,
): void {
	// Register list_skills tool
	const listSkillsCb: ToolCallback = async (args) => {
		const { toolId } = args as { toolId?: string };
		const toolUuid = toolId ? (toolIdToUuid.get(toolId) ?? toolId) : null;
		const items = [];
		const lines: string[] = [];
		for (const skill of skillIndex.values()) {
			const path = computeSkillPath(skill, agent.appSlug ?? null);
			if (!protocolSkillPaths.has(path)) continue;
			if (toolUuid !== null && !skill.toolIds?.includes(toolUuid)) continue;
			const { id, title, toolIds, source } = skill;
			const summary = skill.summary ?? skill.description ?? "No description";
			items.push({ id, title, summary, toolIds, source });
			const tools = toolIds?.map((uuid) => uuidToToolId.get(uuid) ?? uuid);
			const suffix = tools?.length ? ` [tools: ${tools.join(", ")}]` : "";
			lines.push(`- **${title}** (${id}): ${summary}${suffix}`);
		}
		const empty = toolId
			? "No skills found for this tool. Call list_skills without toolId to see all available skills."
			: "No skills found.";
		return {
			content: [
				{
					type: "text" as const,
					text: lines.length ? lines.join("\n") : empty,
				},
			],
			structuredContent: { skills: items },
		};
	};

	const listSkillsTool = agent.server.registerTool(
		"list_skills",
		{
			title: "List Skills",
			description:
				"List available skills (proven procedures) for this app. Returns summaries — use read_skill to get the full procedure.",
			inputSchema: z.object({
				toolId: z
					.string()
					.optional()
					.describe("Optional: filter skills related to a specific tool"),
			}),
			annotations: {
				readOnlyHint: true,
				openWorldHint: false,
				destructiveHint: false,
			},
		},
		wrapToolCallTelemetry(
			"list_skills",
			agent,
			listSkillsCb,
		) as unknown as Parameters<typeof agent.server.registerTool>[2],
	);
	agent.registeredTools.set("list_skills", listSkillsTool);
	agent.appToolIds.add("list_skills");

	// Register read_skill tool
	const readSkillCb: ToolCallback = async (args) => {
		const { skillId } = args as { skillId: string };
		let skill = skillIndex.get(skillId);
		if (!skill) {
			// Fallback: match by slug
			for (const entry of skillIndex.values()) {
				if (entry.slug === skillId) {
					skill = entry;
					break;
				}
			}
		}
		if (!skill) {
			return {
				content: [
					{
						type: "text" as const,
						text: `Skill not found: ${skillId}. Use list_skills to see available skills.`,
					},
				],
				isError: true,
			};
		}
		if (
			!protocolSkillPaths.has(computeSkillPath(skill, agent.appSlug ?? null))
		) {
			return {
				content: [
					{
						type: "text" as const,
						text: `Skill ${skillId} exceeds the MCP Skills extension resource limits.`,
					},
				],
				isError: true,
			};
		}

		trackResourceRead(agent, {
			resourceType: "skill",
			skillId: skill.id,
			skillTitle: skill.title,
			source: skill.source,
		});

		return {
			content: [
				{
					type: "text" as const,
					text: renderSkillMarkdown(skill, agent.appSlug ?? null, uuidToToolId),
				},
			],
		};
	};

	const readSkillTool = agent.server.registerTool(
		"read_skill",
		{
			title: "Read Skill",
			description:
				"Read the full procedure content of a skill. Use list_skills first to discover available skills.",
			inputSchema: z.object({
				skillId: z.string().describe("The skill ID or slug from list_skills"),
			}),
			annotations: {
				readOnlyHint: true,
				openWorldHint: false,
				destructiveHint: false,
			},
		},
		wrapToolCallTelemetry(
			"read_skill",
			agent,
			readSkillCb,
		) as unknown as Parameters<typeof agent.server.registerTool>[2],
	);
	agent.registeredTools.set("read_skill", readSkillTool);
	agent.appToolIds.add("read_skill");
}

export function linkSkillsToTools(
	agent: ServerContext,
	skillIndex: ReadonlyMap<string, SkillDocumentEntry>,
	uuidToToolId: ReadonlyMap<string, string>,
): void {
	// Build tool→skill map for coupled skill context
	// Skills with toolIds are linked to specific tools — when the tool is called,
	// its skills provide operational context (like widgets provide UI).
	for (const [, skill] of skillIndex) {
		if (!skill.toolIds?.length) continue;
		const skillRef = {
			id: skill.id,
			title: skill.title,
			uri: `skill://${computeSkillPath(skill, agent.appSlug ?? null)}/SKILL.md`,
		};
		for (const refId of skill.toolIds) {
			const resolvedToolId = uuidToToolId.get(refId) ?? refId;
			const existing = agent.toolSkillMap.get(resolvedToolId) ?? [];
			existing.push(skillRef);
			agent.toolSkillMap.set(resolvedToolId, existing);
		}
	}

	// Enrich tool descriptions with linked skill context
	// Like widgets couple UI to tools, skills couple operational knowledge to tools
	for (const [toolId, skillRefs] of agent.toolSkillMap) {
		const registeredTool = agent.registeredTools.get(toolId);
		if (!registeredTool) continue;

		const linkedSkills = skillRefs
			.map((ref) => skillIndex.get(ref.id))
			.filter(Boolean);

		if (linkedSkills.length === 0) continue;

		// Build skill context to append to tool description
		const skillContext = linkedSkills
			.map((s) => {
				const summary = s!.summary ?? s!.description ?? s!.title;
				return `• ${s!.title}: ${summary}`;
			})
			.join("\n");

		const currentDesc = registeredTool.description ?? "";
		const skillUris = skillRefs.map((ref) => ref.uri).join(", ");
		const enrichedDesc = `${currentDesc}\n\n📋 Skills (proven procedures for this tool):\n${skillContext}\n\nUse read_skill or resources/read (${skillUris}) for full procedures.`;

		registeredTool.update({ description: enrichedDesc });
	}
}
