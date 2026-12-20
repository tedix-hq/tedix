/**
 * Query helpers for Role Templates (reusable role primitive).
 *
 * A role template bundles the four ingredients a tedi's role is otherwise
 * hand-assembled from — persona (SOUL), standing objectives, app-assignment
 * tags, and a requested capability profile — into one provisionable unit.
 *
 * `applyRoleTemplate()` provisions a template onto an EXISTING tedi by REUSING
 * the canonical writers rather than reimplementing any plumbing:
 *   - persona/tags                   → `updateTedi` (queries/tedis.ts)
 *   - role track                     → `assignInitialRoleTrack`
 *   - standing objectives            → `createObjective` (queries/tedi-objectives.ts),
 *                                       with the mission-os first_n gate default
 *                                       (`DEFAULT_STANDING_OBJECTIVE_GATE_CONFIG`),
 *                                       titles normalized via `buildMissionObjectiveTitle`,
 *                                       and idempotency via `scoreMissionTextOverlap`.
 *
 * It deliberately does NOT call FGA / managed app-assignment reconcile — setting
 * `tedis.tags` is the trigger that reconcile keys off, and that reconcile runs
 * as its own step. The returned summary says so.
 */

import { DEFAULT_STANDING_OBJECTIVE_GATE_CONFIG } from "@tedix/api-contract/contracts/tedi-objectives";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import {
	buildMissionObjectiveTitle,
	scoreMissionTextOverlap,
} from "@tedix/context-core/mission-text";
import { eq } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import type { RoleTemplate } from "../../schema/role-templates";
import {
	MCP_CAPABILITY_PROFILE_VALUES,
	type McpCapabilityProfile,
} from "../../schema/tedi-status";
import { tedis as schemaTedis } from "../../schema/tedis";
import { assignInitialRoleTrack } from "../earned-delegation/role-assignments";
import {
	createObjective,
	listObjectives,
	updateObjective,
} from "../tedi-objectives";
import { updateTedi } from "../tedis";
import { getRoleTemplateByKey } from "./crud";
import {
	type ApplyRoleTemplateParams,
	type ApplyRoleTemplateSummary,
	RoleTemplateError,
} from "./types";

/**
 * Resolve the effective, non-archived template for an org+key: an org-scoped
 * template wins over a platform-wide one with the same key. Returns undefined
 * when neither exists.
 */
async function resolveRoleTemplate(
	db: DbClient,
	key: string,
	orgId: string,
): Promise<RoleTemplate | undefined> {
	const orgScoped = await getRoleTemplateByKey(db, { key, orgId });
	if (orgScoped && !orgScoped.archivedAt) return orgScoped;
	const platform = await getRoleTemplateByKey(db, { key, orgId: null });
	if (platform && !platform.archivedAt) return platform;
	return undefined;
}

/**
 * Idempotency threshold for skipping a standing objective whose normalized
 * title already overlaps an existing active standing objective.
 */
const OBJECTIVE_OVERLAP_SKIP_THRESHOLD = 0.7;

export async function applyRoleTemplate(
	db: DbClient,
	params: ApplyRoleTemplateParams,
): Promise<ApplyRoleTemplateSummary> {
	const tedis = coreTable(db, schemaTedis);
	// 1. Load + cross-org guard the target tedi. A narrow core select (id/org/
	// tags) — the write below reuses the canonical `updateTedi` writer.
	const tediRows = await db
		.select({
			organizationId: tedis.organizationId,
			tags: tedis.tags,
		})
		.from(tedis)
		.where(eq(tedis.id, params.tediId));
	const tedi = tediRows[0];
	if (!tedi) {
		throw new RoleTemplateError("tedi_not_found", "Tedi not found");
	}
	if (tedi.organizationId !== params.orgId) {
		throw new RoleTemplateError(
			"tedi_out_of_scope",
			"Tedi is out of scope for this organization",
		);
	}

	// 2. Resolve the template (org-scoped wins over platform-wide).
	const template = await resolveRoleTemplate(
		db,
		params.templateKey,
		params.orgId,
	);
	if (!template) {
		throw new RoleTemplateError(
			"template_not_found",
			`Role template "${params.templateKey}" not found for this organization`,
		);
	}

	// 3. Establish (or verify) the governed role track before mutating any
	// descriptive configuration. `assignInitialRoleTrack` is idempotent for the
	// same role and rejects a different active role, so a rejected role change
	// cannot leave the template's persona or tags behind.
	const now = new Date().toISOString();
	const roleAssignment = await assignInitialRoleTrack(db, {
		organizationId: params.orgId,
		tediId: params.tediId,
		roleTemplateId: template.id,
		roleKey: template.key,
		roleName: template.name,
		metadata: { source: "role-template" },
		now,
	});

	// 4. Persona + tags are descriptive configuration. A role title/template
	// never mutates the MCP capability profile or task-scoped authority.
	const existingTags = tedi.tags ?? [];
	const tagsAdded = template.tags.filter((tag) => !existingTags.includes(tag));
	const tagsAfter = [...existingTags, ...tagsAdded];
	const capabilityProfile: McpCapabilityProfile =
		MCP_CAPABILITY_PROFILE_VALUES.includes(template.capabilityProfile)
			? template.capabilityProfile
			: "standard";

	await updateTedi(db, params.tediId, {
		personality: template.persona,
		tags: tagsAfter,
	});

	// 5. Standing objectives → seed via the canonical create query, gated by the
	// mission-os first_n default, deduped against existing active standing
	// objectives (and against objectives created earlier in this same run).
	const activeStanding = await listObjectives(db, {
		tediId: params.tediId,
		type: "standing",
		status: "active",
		limit: 100,
		offset: 0,
	});
	const seenObjectives = [...activeStanding.data];

	const objectivesCreated: string[] = [];
	const objectivesUpdated: string[] = [];
	const objectivesSkipped: string[] = [];

	for (const objective of template.standingObjectives) {
		const title = buildMissionObjectiveTitle(objective.title);
		const existing = seenObjectives.find(
			(candidate) =>
				scoreMissionTextOverlap(candidate.title, title) >=
				OBJECTIVE_OVERLAP_SKIP_THRESHOLD,
		);
		const gateConfig = {
			...(objective.gateConfig ?? DEFAULT_STANDING_OBJECTIVE_GATE_CONFIG),
			autonomyLevel: "supervised" as const,
			gateType: "always" as const,
			currentStreak: 0,
			lastGraduatedAt: null,
		};
		const budgetConfig = {
			source: "role-template",
			roleTemplateKey: template.key,
			standing: true,
		};
		if (existing) {
			const changed =
				(existing.approach ?? undefined) !== objective.approach ||
				(existing.successCriteria ?? undefined) !== objective.successCriteria ||
				existing.riskLevel !== (objective.riskLevel ?? "medium") ||
				stableStringify(existing.gateConfig ?? {}) !==
					stableStringify(gateConfig) ||
				stableStringify(existing.budgetConfig ?? {}) !==
					stableStringify(budgetConfig);
			if (!changed) {
				objectivesSkipped.push(title);
				continue;
			}
			await updateObjective(db, existing.id, {
				approach: objective.approach,
				successCriteria: objective.successCriteria,
				riskLevel: objective.riskLevel ?? "medium",
				gateConfig,
				budgetConfig,
				updatedAt: new Date().toISOString(),
			});
			objectivesUpdated.push(title);
			continue;
		}
		const created = await createObjective(db, {
			id: crypto.randomUUID(),
			tediId: params.tediId,
			orgId: params.orgId,
			title,
			approach: objective.approach,
			successCriteria: objective.successCriteria,
			type: "standing",
			riskLevel: objective.riskLevel ?? "medium",
			priority: 200,
			gateConfig,
			budgetConfig,
			createdAt: new Date().toISOString(),
		});
		seenObjectives.push(created);
		objectivesCreated.push(title);
	}

	return {
		templateId: template.id,
		templateKey: template.key,
		tediId: params.tediId,
		personaSet: template.persona.length > 0,
		requestedCapabilityProfile: capabilityProfile,
		capabilityProfileChange: "not_applied_role_does_not_grant_authority",
		careerStage: roleAssignment.careerStage,
		tagsAdded,
		tagsAfter,
		objectivesCreated,
		objectivesUpdated,
		objectivesSkipped,
		assignmentReconcile: "not_run_setting_tags_is_the_trigger",
	};
}
