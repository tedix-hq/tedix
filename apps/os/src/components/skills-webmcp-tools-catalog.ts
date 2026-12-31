import type { SkillEntry } from "@tedix/api-contract/schemas/cognitive";
import { skillDeclaresReadOnly } from "@tedix/api-contract/utils/skill-frontmatter";
import type { WebMcpToolDef } from "@tedix/webmcp-core/model-context";
import { webMcpError, webMcpResult } from "@tedix/webmcp-core/model-context";
import {
	executeArgs,
	type ResolveSkillsWebMcpDeps,
} from "@/components/skills-webmcp-tools-deps";
import { toWebMcpFailure } from "@/components/webmcp-execute";

const WORKFLOW_FILE = "scripts/workflow.ts";

function skillDeepLink(skillId: string): string {
	return `/skills/${skillId}`;
}

// Summary projections omit files, so they cannot establish executability.
function skillListRow(entry: SkillEntry) {
	const row: Record<string, unknown> = {
		id: entry.id,
		slug: entry.slug ?? null,
		title: entry.title,
		description: entry.summary ?? entry.description ?? null,
		lifecycleState: entry.lifecycleState ?? null,
		...(entry.declaresReadOnly ? { declaresReadOnly: true } : {}),
		deepLink: skillDeepLink(entry.id),
	};
	if (entry.files && typeof entry.files === "object") {
		row["executable"] = WORKFLOW_FILE in entry.files;
	}
	return row;
}

export function buildSkillCatalogTools(
	resolveDeps: ResolveSkillsWebMcpDeps,
	currentSkillId?: string,
): WebMcpToolDef[] {
	return [
		{
			name: "list_skills",
			annotations: { readOnlyHint: true, untrustedContentHint: true },
			description:
				"List the organization's skills — its saved automations executed by a chosen tedi (agent) — with per-skill deep links the human can open in the Skills page.",
			inputSchema: {
				type: "object",
				properties: {
					limit: {
						type: "integer",
						minimum: 1,
						maximum: 50,
						description: "Maximum skills to return (default 25).",
					},
					domain: {
						type: "string",
						description: "Filter by domain name.",
					},
					tediId: {
						type: "string",
						description: "Filter to skills owned by this tedi id.",
					},
				},
				additionalProperties: false,
			},
			execute: async (args, executeOptions) => {
				try {
					const requestedLimit = args["limit"];
					const limit =
						typeof requestedLimit === "number" &&
						Number.isFinite(requestedLimit)
							? Math.min(50, Math.max(1, Math.trunc(requestedLimit)))
							: 25;
					const deps = await resolveDeps();
					const { entries, total } = await deps.listSkills(
						{
							limit,
							domain:
								typeof args["domain"] === "string" ? args["domain"] : undefined,
							tediId:
								typeof args["tediId"] === "string" ? args["tediId"] : undefined,
							summary: true,
						},
						...executeArgs(executeOptions),
					);
					return webMcpResult({
						skills: entries.map(skillListRow),
						total,
					});
				} catch (error) {
					return toWebMcpFailure(error);
				}
			},
		},
		{
			name: "get_skill",
			annotations: { readOnlyHint: true, untrustedContentHint: true },
			description:
				"Get one organization skill — a saved automation executed by a chosen tedi — including whether it is executable as an automation; the human can open it at the deep link.",
			inputSchema: {
				type: "object",
				properties: {
					skillId: {
						type: "string",
						description: currentSkillId
							? `Skill id. Defaults to the currently open skill (${currentSkillId}).`
							: "Skill id (see list_skills).",
					},
				},
				...(currentSkillId ? {} : { required: ["skillId"] }),
				additionalProperties: false,
			},
			execute: async (args, executeOptions) => {
				try {
					const skillId =
						typeof args["skillId"] === "string" && args["skillId"] !== ""
							? args["skillId"]
							: currentSkillId;
					if (!skillId) {
						return webMcpError("skillId is required (see list_skills).");
					}
					const deps = await resolveDeps();
					const { entry } = await deps.getSkill(
						{ id: skillId },
						...executeArgs(executeOptions),
					);
					if (!entry) {
						return webMcpError(`No skill found with id "${skillId}".`);
					}
					return webMcpResult(
						{
							id: entry.id,
							slug: entry.slug ?? null,
							title: entry.title,
							description: entry.summary ?? entry.description ?? null,
							lifecycleState: entry.lifecycleState ?? null,
							...(skillDeclaresReadOnly(entry.content)
								? { declaresReadOnly: true }
								: {}),
							executable: Boolean(entry.files?.[WORKFLOW_FILE]),
							revision: entry.revision,
							successCount: entry.successCount,
							failureCount: entry.failureCount,
							lastUsedAt: entry.lastUsedAt ?? null,
						},
						skillDeepLink(entry.id),
					);
				} catch (error) {
					return toWebMcpFailure(error);
				}
			},
		},
	];
}
