/** Skill validation and tool coverage auditing. */

import { isToolExcludedFromSkillCoverage } from "@tedix/api-contract/schemas/tool-policy-metadata";
import { getAppById } from "@tedix/db/queries/app-records";
import {
	listSkillsByApp,
	listSkillsByTedi,
} from "@tedix/db/queries/cognitive/skill-catalog";
import { listAllSkillsForOrg } from "@tedix/db/queries/cognitive/skill-inventory";
import { listSkillCoverageToolsForApp } from "@tedix/db/queries/cognitive/skill-tool-metadata";
import {
	type SkillValidationResult,
	validateSkillInput,
} from "@tedix/db/queries/cognitive/skill-validation";
import { readFactoryConstants } from "@tedix/db/queries/cognitive/skill-factory-validation";
import { ownerTediNamespaceIssues } from "../../services/skill-owner-tedi-check";
import { AUTHZ } from "../orpc-authorization";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { withOrg } from "../org-scope";
import {
	extractMcpToolMetadata,
	mergeToolSlugsFromInputAndMetadata,
} from "./cognitive-skill-normalization";
import { resolveAppId } from "./cognitive-skill-shared";
import { authedSkills } from "./cognitive-shared";

export const skillsValidate = authedSkills.validate
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;

		const appId = await resolveAppId(context, input);
		if (input.toolSlugs?.length && !appId) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"toolSlugs requires appId or appSlug for resolution scope",
			);
		}
		const { allToolSlugs, metadataToolSlugs } =
			mergeToolSlugsFromInputAndMetadata(input);
		const result = await validateSkillInput(
			context.db,
			{
				title: input.title,
				description: input.description,
				summary: input.summary,
				content: input.content,
				files: input.files ?? null,
				toolSlugs: allToolSlugs,
				metadataToolSlugs,
				organizationId: orgId,
			},
			appId,
		);
		// A draft has no stored owner yet; a create_factory draft names it.
		const workflow = input.files?.["scripts/workflow.ts"];
		return withOwnerTediIssues(context, orgId, result, {
			content: input.content ?? "",
			ownerTediId: workflow
				? (readFactoryConstants(workflow)?.ownerTediId ?? null)
				: null,
		});
	});

async function withOwnerTediIssues(
	context: BaseContext,
	organizationId: string,
	result: SkillValidationResult,
	input: { content: string; ownerTediId: string | null },
): Promise<SkillValidationResult> {
	const issues = await ownerTediNamespaceIssues(context.db, {
		organizationId,
		...input,
	});
	if (!issues.length) return result;
	return { ...result, valid: false, errors: [...result.errors, ...issues] };
}

export const skillsAuditToolCoverage = authedSkills.auditToolCoverage
	.use(AUTHZ.tedisRead)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		const limit = Math.min(Math.max(input.limit ?? 250, 1), 500);
		const scopeAppId = await resolveAppId(context, input);
		const app = scopeAppId ? await getAppById(context.db, scopeAppId) : null;
		const appSlug = input.appSlug ?? app?.slug ?? null;

		const skills = scopeAppId
			? await listSkillsByApp(context.db, orgId, scopeAppId, {
					limit,
					tediId: input.tediId,
				})
			: input.tediId
				? await listSkillsByTedi(context.db, orgId, input.tediId, { limit })
				: (
						await listAllSkillsForOrg(context.db, orgId, {
							limit,
						})
					).entries;

		const tools = scopeAppId
			? await listSkillCoverageToolsForApp(context.db, scopeAppId)
			: [];
		const activeTools = tools.filter((tool) => tool.enabled !== false);
		const excludedTools = activeTools.filter((tool) =>
			isToolExcludedFromSkillCoverage(
				tool.meta as Record<string, unknown> | null | undefined,
			),
		);
		const auditableTools = input.includeExcludedTools
			? activeTools
			: activeTools.filter(
					(tool) =>
						!isToolExcludedFromSkillCoverage(
							tool.meta as Record<string, unknown> | null | undefined,
						),
				);
		const toolsByName = new Map(activeTools.map((tool) => [tool.toolId, tool]));
		const coveredToolIds = new Set<string>();
		const skillsWithoutToolCoverage: Array<{
			id: string;
			slug: string | null | undefined;
			title: string;
			hasWorkflow: boolean;
		}> = [];
		const skillsWithUnresolvedToolMetadata: Array<{
			id: string;
			slug: string | null | undefined;
			title: string;
			toolNames: string[];
		}> = [];

		for (const skill of skills) {
			const explicitToolIds =
				(skill.toolIds as string[] | null | undefined) ?? [];
			const metadataToolNames = extractMcpToolMetadata(skill.content);
			const resolvedMetadataToolIds = scopeAppId
				? metadataToolNames
						.map((toolName) => toolsByName.get(toolName)?.id)
						.filter((id): id is string => typeof id === "string")
				: [];
			for (const id of [...explicitToolIds, ...resolvedMetadataToolIds]) {
				coveredToolIds.add(id);
			}
			const unresolvedMetadataToolNames = scopeAppId
				? metadataToolNames.filter((toolName) => !toolsByName.has(toolName))
				: metadataToolNames;
			if (unresolvedMetadataToolNames.length) {
				skillsWithUnresolvedToolMetadata.push({
					id: skill.id,
					slug: skill.slug,
					title: skill.title,
					toolNames: unresolvedMetadataToolNames,
				});
			}
			const files = skill.files as Record<string, unknown> | null | undefined;
			if (
				explicitToolIds.length === 0 &&
				resolvedMetadataToolIds.length === 0
			) {
				skillsWithoutToolCoverage.push({
					id: skill.id,
					slug: skill.slug,
					title: skill.title,
					hasWorkflow: !!files?.["scripts/workflow.ts"],
				});
			}
		}

		const toolsWithoutSkillCoverage = auditableTools
			.filter((tool) => !coveredToolIds.has(tool.id))
			.map((tool) => ({
				id: tool.id,
				toolId: tool.toolId,
				title: tool.title,
				readOnly: tool.annotations?.readOnlyHint === true,
				hasOutputSchema: tool.outputSchema != null,
			}));
		const readOnlyToolsMissingOutputSchema = auditableTools
			.filter(
				(tool) =>
					tool.annotations?.readOnlyHint === true && tool.outputSchema == null,
			)
			.map((tool) => ({
				id: tool.id,
				toolId: tool.toolId,
				title: tool.title,
			}));

		const warnings: string[] = [];
		if (!scopeAppId) {
			warnings.push(
				"Choose an app to check which tools skills use and whether the tools describe what they return.",
			);
		}
		if (scopeAppId && activeTools.length === 0) {
			warnings.push(
				"The selected app has no active tools. Check that you chose the right app before treating this as a complete check.",
			);
		}
		if (skills.length >= limit) {
			warnings.push(
				`This check reached its maximum of ${limit} skills and may be incomplete. Check more skills or narrow the check to one app or agent.`,
			);
		}

		return {
			appId: scopeAppId,
			appSlug,
			summaryOnly: input.summary ?? false,
			skillCount: skills.length,
			toolCount: auditableTools.length,
			excludedToolCount: excludedTools.length,
			coveredToolCount: auditableTools.filter((tool) =>
				coveredToolIds.has(tool.id),
			).length,
			uncoveredToolCount: toolsWithoutSkillCoverage.length,
			skillsWithoutToolCoverage: input.summary ? [] : skillsWithoutToolCoverage,
			toolsWithoutSkillCoverage: input.summary ? [] : toolsWithoutSkillCoverage,
			readOnlyToolsMissingOutputSchema: input.summary
				? []
				: readOnlyToolsMissingOutputSchema,
			skillsWithUnresolvedToolMetadata: input.summary
				? []
				: skillsWithUnresolvedToolMetadata,
			warnings: input.summary
				? [
						...warnings,
						"This summary leaves out the lists of skills and tools. Run the full check to see all findings.",
					]
				: warnings,
		};
	});
