/**
 * Install what a blueprint carries as source into the instantiating
 * organization: the steward tedi from its template, and each skill asset as a
 * DRAFT owned by that steward. Nothing here activates or certifies a skill; an
 * owner or admin of the installing organization still has to certify it with
 * a certification run before anything runs it unattended.
 *
 * These writes happen before the workspace batch and are not part of it: a
 * tedi needs its identity provisioned outside D1. Every step is idempotent, so
 * a retry after a failed workspace write reuses what the first try created.
 */

import type {
	OsBlueprintDefinition,
	OsBlueprintInstalledAssets,
} from "@tedix/api-contract/schemas/os-workspaces";
import { getSkillEntryBySlug } from "@tedix/db/queries/cognitive/skill-crud";
import { getTediBySlug } from "@tedix/db/queries/tedis";
import {
	type BaseContext,
	createError,
	ErrorCodes,
	hasTedisCreateAuthorization,
	hasTedisWriteAuthorization,
} from "../rpc/orpc";
import { createSkillFromInput } from "../rpc/routers/cognitive-skill-shared";
import { createTediForBlueprintSteward } from "../rpc/routers/tedis/create";
import {
	ensureWorkspaceSkillDependencyLinks,
	ensureWorkspaceSkillLink,
} from "../rpc/routers/os-workspaces-shared";
import { skillSourceDigest } from "./os-blueprint-preflight";
import { ensureWorkspaceTediRole } from "./os-workspace-tedi-role";

async function installSteward(
	context: BaseContext,
	organizationId: string,
	definition: OsBlueprintDefinition,
): Promise<OsBlueprintInstalledAssets["stewardTedi"]> {
	const steward = definition.requirements?.steward;
	if (!steward) return null;
	const existing = await getTediBySlug(
		context.db,
		organizationId,
		steward.tediSlug,
	);
	if (existing) return { id: existing.id, slug: existing.slug, created: false };
	if (!steward.template)
		throw createError(
			ErrorCodes.UNPROCESSABLE_CONTENT,
			`No tedi ${steward.tediSlug} exists in this organization to steward the blueprint`,
		);
	if (!hasTedisCreateAuthorization(context))
		throw createError(
			ErrorCodes.FORBIDDEN,
			`Creating the blueprint's steward tedi ${steward.tediSlug} requires permission to create tedis`,
		);
	const created = await createTediForBlueprintSteward(context, {
		name: steward.template.name,
		slug: steward.tediSlug,
		displayName: steward.template.displayName,
		personality: steward.template.personality,
		registerDescopeAih: false,
	});
	return { id: created.id, slug: created.slug, created: true };
}

export async function installBlueprintPortableAssets(
	context: BaseContext,
	organizationId: string,
	definition: OsBlueprintDefinition,
): Promise<OsBlueprintInstalledAssets> {
	const stewardTedi = await installSteward(context, organizationId, definition);
	const skills: OsBlueprintInstalledAssets["skills"] = [];
	for (const asset of definition.skills ?? []) {
		const existing = await getSkillEntryBySlug(
			context.db,
			organizationId,
			asset.slug,
		);
		if (existing) {
			// Preflight already refused a mismatch; re-check so a skill edited in
			// between is never reported as the blueprint's copy.
			const matches =
				existing.lifecycleState !== "archived" &&
				(await skillSourceDigest(
					existing.content,
					(existing.files ?? null) as Record<string, string> | null,
				)) === (await skillSourceDigest(asset.content, asset.files));
			if (!matches)
				throw createError(
					ErrorCodes.CONFLICT,
					`Slug ${asset.slug} is already used by a different skill in this organization`,
				);
			skills.push({
				id: existing.id,
				slug: asset.slug,
				tediId: existing.tediId ?? null,
				revision: existing.revision,
				lifecycleState: existing.lifecycleState,
				created: false,
			});
			continue;
		}
		if (!hasTedisWriteAuthorization(context))
			throw createError(
				ErrorCodes.FORBIDDEN,
				`Recording the blueprint's skill ${asset.slug} requires permission to write skills`,
			);
		const { entry } = await createSkillFromInput(context, organizationId, {
			title: asset.title,
			slug: asset.slug,
			description: asset.description,
			content: asset.content,
			files: Object.keys(asset.files).length ? asset.files : undefined,
			tediId: stewardTedi?.id,
			validate: "error",
			// The blueprint names this exact procedure; a similar local skill is
			// not a reason to refuse it.
			force: true,
		});
		skills.push({
			id: entry.id,
			slug: asset.slug,
			tediId: entry.tediId ?? null,
			revision: entry.revision,
			lifecycleState: entry.lifecycleState,
			created: true,
		});
	}
	return { stewardTedi, skills };
}

/** After the workspace exists: list its skills there and let the steward run in it. */
export async function linkBlueprintPortableAssets(
	context: BaseContext,
	params: {
		organizationId: string;
		workspaceId: string;
		definition: OsBlueprintDefinition;
		installed: OsBlueprintInstalledAssets;
	},
): Promise<void> {
	const scope = {
		organizationId: params.organizationId,
		workspaceId: params.workspaceId,
	};
	if (params.installed.stewardTedi)
		await ensureWorkspaceTediRole(context, {
			...scope,
			tediId: params.installed.stewardTedi.id,
			note: "Blueprint steward",
		});
	for (const installed of params.installed.skills) {
		const asset = params.definition.skills?.find(
			(skill) => skill.slug === installed.slug,
		);
		if (!asset) continue;
		await ensureWorkspaceSkillLink(context, {
			...scope,
			skillId: installed.id,
			name: asset.title,
		});
		await ensureWorkspaceSkillDependencyLinks(context, {
			...scope,
			skill: {
				tediId: installed.tediId,
				content: asset.content,
				files: asset.files,
			},
		});
	}
}
