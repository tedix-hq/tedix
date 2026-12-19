/** Repair handler: reconciles a stored skill with its canonical manifest. */

import { updateSkillEntry } from "@tedix/db/queries/cognitive/skill-crud";
import {
	getSkillEntry,
	getSkillEntryBySlug,
} from "@tedix/db/queries/cognitive/skill-lookups";
import { invalidateSkillCaches } from "../../services/skill-cache-invalidation";
import { computeSkillRepairs } from "@tedix/db/queries/cognitive/skill-repair";
import { getSkillSchedule } from "@tedix/db/queries/skill-schedules/reads";
import { markRowsRead } from "@tedix/db/queries/read-marks";
import type { SkillEntry } from "@tedix/db/schema/cognitive";
import { AUTHZ } from "../orpc-authorization";
import { createError, ErrorCodes } from "../orpc";
import { withOrg } from "../org-scope";
import {
	expectedSkillScheduleProjection,
	skillScheduleProjectionMatches,
	storedSkillScheduleProjection,
	syncSkillScheduleProjection,
	validatedSkillSchedule,
} from "./cognitive-skill-shared";
import { authedSkills } from "./cognitive-shared";

export const skillsRepair = authedSkills.repair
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

		const { changes, patch } = await computeSkillRepairs(context.db, existing);
		const projectedEntry = { ...existing, ...patch } as SkillEntry;
		const manifestSchedule = validatedSkillSchedule(
			projectedEntry.content,
			projectedEntry.tediId,
		);
		const storedSchedule = await getSkillSchedule(context.db, existing.id);
		const scheduleProjectionChanged = !skillScheduleProjectionMatches(
			projectedEntry,
			manifestSchedule,
			storedSchedule,
		);
		if (scheduleProjectionChanged) {
			changes.push({
				code: "SYNC_SCHEDULE_PROJECTION",
				field: "schedule",
				before: storedSkillScheduleProjection(storedSchedule),
				after: expectedSkillScheduleProjection(
					projectedEntry,
					manifestSchedule,
					Boolean(storedSchedule),
				),
				note: "reconciled from the canonical skill manifest",
			});
		}

		if (input.dryRun) {
			return { id: existing.id, applied: false, changes, entry: null };
		}
		await markRowsRead(context.db, orgId, "skill", [existing.id]);

		const hasPatch = Object.keys(patch).length > 0;
		if (!hasPatch && !scheduleProjectionChanged) {
			return { id: existing.id, applied: false, changes, entry: existing };
		}

		if (hasPatch) {
			await updateSkillEntry(context.db, existing.id, patch);
			invalidateSkillCaches(context, orgId, "skill.updated");
		}
		const updated = hasPatch
			? ((await getSkillEntry(context.db, existing.id, orgId)) ??
				projectedEntry)
			: existing;
		if (scheduleProjectionChanged) {
			await syncSkillScheduleProjection(context, updated, manifestSchedule);
		}
		return {
			id: existing.id,
			applied: true,
			changes,
			entry: updated,
		};
	});
