/** Promotion handler: moves a skill through its lifecycle states. */

import {
	getSkillEntry,
	getSkillEntryBySlug,
} from "@tedix/db/queries/cognitive/skill-lookups";
import {
	computeSkillPromotion,
	computeSkillPromotionBlockers,
} from "@tedix/db/queries/cognitive/skill-promotion";
import { markRowsRead } from "@tedix/db/queries/read-marks";
import { assertSkillPromotionPremortem } from "../../services/decision-hygiene";
import { AUTHZ } from "../orpc-authorization";
import { createError, createErrorWithData, ErrorCodes } from "../orpc";
import { withOrg } from "../org-scope";
import { requireSignInForSkillPromotion } from "./skill-activator-checks";
import {
	requireLifecycleOverrideAuthority,
	updateSkillEntryGated,
} from "./skill-governance-checks";
import { WORKFLOW_IMPROVEMENT_TAG } from "./skill-workflow-improvement-checks";
import {
	scheduledSkillPromotionBlocker,
	validatedSkillSchedule,
} from "./cognitive-skill-shared";
import { authedSkills, isLifecycleOverrideAuthority } from "./cognitive-shared";

export const skillsPromote = authedSkills.promote
	.use(AUTHZ.tedisWrite)
	.use(withOrg)
	.handler(async ({ input, context }) => {
		const orgId = context.organizationId;
		if (!input.id && !input.slug) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Either id or slug is required",
			);
		}

		const existing = input.id
			? await getSkillEntry(context.db, input.id, orgId)
			: await getSkillEntryBySlug(context.db, orgId, input.slug!);
		if (!existing) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");

		const forceLifecycle = input.force === true;
		if (forceLifecycle) requireLifecycleOverrideAuthority(context);

		// P5 decision hygiene: record-layer promotions/mutations require a
		// Klein-2007 premortem; operators may skip with a logged reason. Dry
		// runs preview the requirement without blocking.
		const premortemGate = assertSkillPromotionPremortem({
			existing,
			targetLifecycleState: input.lifecycleState,
			premortem: input.premortem,
			skipReason: input.skipPremortemReason,
			operatorAuthority: isLifecycleOverrideAuthority(context),
			dryRun: input.dryRun === true,
		});

		const { changes, patch } = computeSkillPromotion(existing, {
			visibility: input.visibility,
			lifecycleState: input.lifecycleState,
			supersedesId: input.supersedesId,
			revisionReasoning:
				premortemGate.auditLine && input.revisionReasoning
					? `${input.revisionReasoning}\n${premortemGate.auditLine}`
					: (premortemGate.auditLine ?? input.revisionReasoning),
		});
		const blockers = await computeSkillPromotionBlockers(context.db, existing);
		const scheduleBlocker = scheduledSkillPromotionBlocker(existing);
		const allChanges = [
			...(scheduleBlocker ? [scheduleBlocker] : []),
			...blockers,
			...changes,
		];

		if (input.dryRun) {
			return {
				id: existing.id,
				applied: false,
				changes: allChanges,
				entry: null,
			};
		}
		if (existing.tags?.includes(WORKFLOW_IMPROVEMENT_TAG)) {
			throw createError(
				ErrorCodes.CONFLICT,
				"Workflow improvement proposals must use activateWorkflowImprovement",
			);
		}
		if (scheduleBlocker) {
			throw createErrorWithData(ErrorCodes.CONFLICT, scheduleBlocker.note, {
				blockers: [scheduleBlocker],
			});
		}
		if (existing.tediId) requireSignInForSkillPromotion(context);
		validatedSkillSchedule(existing.content, null);

		if (blockers.length > 0) {
			throw createErrorWithData(
				ErrorCodes.CONFLICT,
				`Skill promotion blocked: ${blockers.map((change) => change.code).join(", ")}`,
				{ blockers },
			);
		}

		await markRowsRead(context.db, orgId, "skill", [existing.id]);
		if (Object.keys(patch).length === 0) {
			return {
				id: existing.id,
				applied: false,
				changes: allChanges,
				entry: existing,
			};
		}

		await updateSkillEntryGated(
			context,
			existing.id,
			patch,
			// requireLifecycleOverrideAuthority above proved human/apikey.
			forceLifecycle
				? { force: true, forceAuthority: { kind: "operator" }, promotion: true }
				: { promotion: true },
		);
		const updated = await getSkillEntry(context.db, existing.id, orgId);

		return {
			id: existing.id,
			applied: true,
			changes: allChanges,
			entry: updated ?? null,
		};
	});
