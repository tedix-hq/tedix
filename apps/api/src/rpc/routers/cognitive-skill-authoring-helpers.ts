import type { SkillImproveInputSchema } from "@tedix/api-contract/schemas/cognitive-skills";
import { skillSlug } from "@tedix/api-contract/utils/skill-slug";
import { getNonArchivedSkillEntryBySlug } from "@tedix/db/queries/cognitive/skill-lookups";
import { resolveToolSlugsForApp } from "@tedix/db/queries/cognitive/skill-tool-metadata";
import {
	type SkillValidationIssue,
	validateSkillInput,
} from "@tedix/db/queries/cognitive/skill-validation";
import type { SkillEntry } from "@tedix/db/schema/cognitive";
import type { output } from "zod";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import {
	coerceArrayOptional,
	mergeToolSlugsFromInputAndMetadata,
} from "./cognitive-skill-normalization";
import { applyValidationGate } from "./cognitive-skill-shared";
import {
	ensureWorkspaceSkillDependencyLinks,
	ensureWorkspaceSkillLink,
} from "./os-workspaces-shared";

type SkillImproveInput = output<typeof SkillImproveInputSchema>;

/** Link a skill, its tedi and the connections it uses to a Workspace. */
export async function linkSkillToWorkspace(
	context: BaseContext,
	workspace: { organizationId: string; id: string },
	skill: {
		id: string;
		title: string;
		tediId: string | null;
		content: string | null;
		files: unknown;
	},
) {
	const scope = {
		organizationId: workspace.organizationId,
		workspaceId: workspace.id,
	};
	await ensureWorkspaceSkillLink(context, {
		...scope,
		skillId: skill.id,
		name: skill.title,
	});
	await ensureWorkspaceSkillDependencyLinks(context, { ...scope, skill });
}

export function isTitleOnlySkillEdit(
	input: SkillImproveInput,
): input is SkillImproveInput & { title: string } {
	// A display-title edit does not change the canonical slug or manifest.
	// Do not revalidate stored tools or reconcile timers as a side effect.
	return (
		input.title !== undefined &&
		Object.entries(input).every(
			([key, value]) =>
				value === undefined ||
				[
					"id",
					"expectedRevision",
					"title",
					"revisionReasoning",
					"validate",
				].includes(key),
		)
	);
}

/** Retiring a skill changes only its state; its text and tools stay as saved. */
export function isArchiveOnlySkillEdit(input: SkillImproveInput): boolean {
	return (
		input.lifecycleState === "archived" &&
		Object.entries(input).every(
			([key, value]) =>
				value === undefined ||
				[
					"id",
					"expectedRevision",
					"lifecycleState",
					"acknowledgeUsedBy",
					"revisionReasoning",
					"premortem",
					"skipPremortemReason",
					"force",
					"validate",
				].includes(key),
		)
	);
}

export async function validateSkillSlugChange(
	context: BaseContext,
	orgId: string,
	input: Pick<SkillImproveInput, "slug">,
	existing: Pick<SkillEntry, "id" | "slug">,
) {
	if (input.slug !== undefined && input.slug !== existing.slug) {
		const canonicalSlug = skillSlug(input.slug);
		if (canonicalSlug !== input.slug) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Skill slug must already be canonical lowercase kebab-case",
			);
		}
		const collision = await getNonArchivedSkillEntryBySlug(
			context.db,
			orgId,
			canonicalSlug,
		);
		if (collision && collision.id !== existing.id) {
			throw createError(
				ErrorCodes.CONFLICT,
				`Skill slug ${canonicalSlug} is already owned by a non-archived skill`,
			);
		}
	}
}

export async function validateSkillEditAndResolveTools(
	context: BaseContext,
	input: SkillImproveInput,
	existing: SkillEntry,
	effectiveContent: string,
	scopeAppId: string | null,
) {
	const { allToolSlugs, metadataToolSlugs } =
		mergeToolSlugsFromInputAndMetadata({
			toolSlugs: input.toolSlugs,
			content: effectiveContent,
		});

	// Guard: explicit toolSlugs requires an app scope. Frontmatter metadata
	// may still be validated as a warning when the scope is missing.
	if (input.toolSlugs?.length && !scopeAppId) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"toolSlugs requires appId or appSlug for resolution scope",
		);
	}

	// Validation gate. Improve allows partial input — fall back to existing values.
	const validateMode = input.validate ?? "error";
	let gateWarnings: SkillValidationIssue[] = [];
	if (validateMode !== "skip") {
		const result = await validateSkillInput(
			context.db,
			{
				title: input.title ?? existing.title,
				description: input.description ?? existing.description ?? undefined,
				summary: input.summary ?? existing.summary ?? undefined,
				content: effectiveContent,
				files: input.files ?? existing.files ?? null,
				toolSlugs: allToolSlugs,
				metadataToolSlugs,
				mcpAppBindings: existing.mcpAppBindings,
				organizationId: existing.organizationId,
			},
			scopeAppId,
		);
		gateWarnings = applyValidationGate(result, validateMode);
	}

	// Resolve toolSlugs → UUIDs and merge with toolIds (or existing toolIds).
	let toolIdsUpdate: string[] | undefined;
	if (input.toolIds !== undefined || allToolSlugs.length) {
		const explicit =
			input.toolIds !== undefined
				? (coerceArrayOptional(input.toolIds) ?? [])
				: ((existing.toolIds as string[] | null | undefined) ?? []);
		const slugIds: string[] = [];
		if (allToolSlugs.length && scopeAppId) {
			const { resolvedIds, unresolved } = await resolveToolSlugsForApp(
				context.db,
				scopeAppId,
				allToolSlugs,
			);
			if (unresolved.length > 0 && validateMode === "error") {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`toolSlugs not found in app_tools for app ${scopeAppId}: ${unresolved.join(", ")}`,
				);
			}
			slugIds.push(...resolvedIds);
		}
		const merged = new Set([...explicit, ...slugIds]);
		toolIdsUpdate = [...merged];
	}

	return { gateWarnings, toolIdsUpdate };
}
