/**
 * Capture a workspace's skills as blueprint source, and install what a
 * blueprint carries as source into the instantiating organization: the
 * steward tedi (one the installer chose, else the same-slug tedi, else a new
 * one from its template), and each skill asset as a DRAFT owned by that
 * steward. The steward is always the installing organization's own tedi with
 * its own identity, runtime profile and grants; nothing of the publisher's
 * tedi is copied. Nothing here activates or certifies a skill; an owner or
 * admin of the installing organization still has to certify it with a
 * certification run before anything runs it unattended.
 *
 * These writes happen before the workspace batch and are not part of it: a
 * tedi needs its identity provisioned outside D1. Every step is idempotent, so
 * a retry after a failed workspace write reuses what the first try created.
 */

import {
	type OsBlueprintStewardRequirement,
	type OsBlueprintTediTemplate,
} from "@tedix/api-contract/schemas/os-blueprint-requirements";
import {
	OS_BLUEPRINT_MAX_SKILL_ASSETS,
	OS_BLUEPRINT_SKILL_WORKFLOW_FILE,
	type OsBlueprintDefinition,
	type OsBlueprintSkillAsset,
	OsBlueprintSkillAssetSchema,
} from "@tedix/api-contract/schemas/os-blueprint-definition";
import { type OsBlueprintInstalledAssets } from "@tedix/api-contract/schemas/os-blueprints";
import type { DbClient } from "@tedix/db/client";
import {
	getSkillEntry,
	getSkillEntryBySlug,
} from "@tedix/db/queries/cognitive/skill-lookups";
import {
	getTediByIdForOrganization,
	getTediBySlug,
} from "@tedix/db/queries/tedi-reads";
import { type BaseContext, createError, ErrorCodes } from "../rpc/orpc";
import {
	hasTedisCreateAuthorization,
	hasTedisWriteAuthorization,
} from "../rpc/orpc-authorization";
import { createSkillFromInput } from "../rpc/routers/cognitive-skill-shared";
import { createTediForBlueprintSteward } from "../rpc/routers/tedis/create";
import {
	ensureWorkspaceSkillDependencyLinks,
	ensureWorkspaceSkillLink,
} from "../rpc/routers/os-workspaces-shared";
import { skillSourceDigest } from "./blueprint-skill-decisions";
import {
	isOtherMembersPersonalTedi,
	resolveChosenSteward,
} from "./blueprint-steward-decisions";
import { ensureWorkspaceTediRole } from "./os-workspace-tedi-role";

async function installSteward(
	context: BaseContext,
	organizationId: string,
	definition: OsBlueprintDefinition,
	stewardTediId: string | null,
): Promise<OsBlueprintInstalledAssets["stewardTedi"]> {
	if (stewardTediId) {
		// Preflight already refused a bad choice; re-check so a tedi archived or
		// moved in between never stewards the instance.
		const chosen = await resolveChosenSteward(
			context.db,
			organizationId,
			stewardTediId,
			context.authType === "user" ? (context.user?.sub ?? null) : null,
		);
		if (chosen.problem || !chosen.tedi)
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				`The chosen steward cannot steward this blueprint: ${chosen.problem?.reason ?? "the tedi is no longer available"}`,
			);
		return { id: chosen.tedi.id, slug: chosen.tedi.slug, created: false };
	}
	const steward = definition.requirements?.steward;
	if (!steward) return null;
	const existing = await getTediBySlug(
		context.db,
		organizationId,
		steward.tediSlug,
	);
	if (existing) {
		if (
			isOtherMembersPersonalTedi(
				existing,
				context.authType === "user" ? (context.user?.sub ?? null) : null,
			)
		)
			throw createError(
				ErrorCodes.UNPROCESSABLE_CONTENT,
				`Steward tedi ${existing.slug} is another member's personal tedi; choose an organization tedi or one of your own`,
			);
		return { id: existing.id, slug: existing.slug, created: false };
	}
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
	options: { stewardTediId?: string | null } = {},
): Promise<OsBlueprintInstalledAssets> {
	const stewardTedi = await installSteward(
		context,
		organizationId,
		definition,
		options.stewardTediId ?? null,
	);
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

/** The longest steward personality a tedi template carries. */
const TEMPLATE_PERSONALITY_MAX = 5000;

function tediTemplate(tedi: {
	slug: string;
	name: string;
	displayName: string | null;
	personality: string | null;
}): OsBlueprintTediTemplate | undefined {
	// Instantiation recreates the steward under this slug, so only a slug it
	// can recreate gets a template.
	if (!/^[a-z0-9-]{1,50}$/.test(tedi.slug)) return undefined;
	return {
		name: tedi.name.slice(0, 100),
		...(tedi.displayName
			? { displayName: tedi.displayName.slice(0, 100) }
			: {}),
		...(tedi.personality && tedi.personality.length <= TEMPLATE_PERSONALITY_MAX
			? { personality: tedi.personality }
			: {}),
	};
}

/**
 * What a workspace saved as a blueprint carries so another organization can
 * install its skills: each skill linked to the workspace as source (SKILL.md
 * and files, at its current revision), and a steward tedi with a template.
 *
 * The steward is the inherited one when the workspace came from a blueprint;
 * otherwise the tedi that owns every carried skill. Skill and tedi row ids
 * never leave the organization; instantiation elsewhere records the carried
 * copies as drafts owned by a steward created there.
 */
export async function captureWorkspacePortableAssets(
	db: DbClient,
	params: {
		organizationId: string;
		skillIds: string[];
		inheritedSteward: OsBlueprintStewardRequirement | undefined;
	},
): Promise<{
	skills: OsBlueprintSkillAsset[];
	steward: OsBlueprintStewardRequirement | undefined;
}> {
	const skills: OsBlueprintSkillAsset[] = [];
	const owners = new Set<string | null>();
	for (const skillId of new Set(params.skillIds)) {
		const skill = await getSkillEntry(db, skillId, params.organizationId);
		if (!skill || skill.lifecycleState === "archived") continue;
		if (!skill.slug)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Give skill ${skill.title} a slug before saving a blueprint`,
			);
		const { "SKILL.md": _skillMd, ...files } = (skill.files ?? {}) as Record<
			string,
			string
		>;
		const parsed = OsBlueprintSkillAssetSchema.safeParse({
			role: OS_BLUEPRINT_SKILL_WORKFLOW_FILE in files ? "flow" : "skill",
			slug: skill.slug,
			title: skill.title.slice(0, 200),
			...(skill.description
				? { description: skill.description.slice(0, 2000) }
				: {}),
			content: skill.content,
			files,
		});
		if (!parsed.success)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Skill ${skill.slug} cannot be carried in a blueprint: ${parsed.error.issues[0]?.message ?? "invalid source"}`,
			);
		skills.push(parsed.data);
		owners.add(skill.tediId ?? null);
	}
	if (skills.length > OS_BLUEPRINT_MAX_SKILL_ASSETS)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Workspace exceeds the blueprint limit of ${OS_BLUEPRINT_MAX_SKILL_ASSETS} skills`,
		);

	let steward = params.inheritedSteward;
	if (steward && !steward.template) {
		const tedi = await getTediBySlug(
			db,
			params.organizationId,
			steward.tediSlug,
		);
		const template = tedi ? tediTemplate(tedi) : undefined;
		if (template) steward = { ...steward, template };
	} else if (!steward && owners.size === 1) {
		const [ownerId] = owners;
		const tedi = ownerId
			? await getTediByIdForOrganization(db, ownerId, params.organizationId)
			: undefined;
		const template = tedi ? tediTemplate(tedi) : undefined;
		if (tedi && template) steward = { tediSlug: tedi.slug, template };
	}
	return { skills, steward };
}
