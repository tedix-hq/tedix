/**
 * `pause_skill_schedule` / `resume_skill_schedule` /
 * `update_skill_schedule`: change one skill's `capabilities.schedule`
 * policy and nothing else.
 *
 * A schedule is manifest-owned, so the only way to change it is a skill
 * revision; `improve_skills` can do that but rewrites whatever content it is
 * handed and sits behind a human card for agent callers. These verbs change
 * exactly the named keys, through the same improve path (so the D1 schedule
 * row and the manifest stay in step and the scheduler's drift check holds),
 * and their names fall under the platform's `skills_and_schedules` autonomy
 * default for the organization's own people and tedis. The schedule-owner
 * check inside improve still applies: a tedi may only change a schedule on a
 * skill it owns. Giving a first schedule to a skill that has none is for a
 * signed-in owner or admin only.
 */
import { createRouterClient } from "@orpc/server";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { deleteSkillSchedule } from "@tedix/db/queries/skill-schedules/lifecycle";
import { getSkillSchedule } from "@tedix/db/queries/skill-schedules/reads";
import {
	addSkillSchedule,
	removeFactorySchedule,
	setFactoryScheduleCadence,
	setFactoryScheduleEnabled,
} from "../../services/factory-lifecycle";
import { readRunsAt } from "../../services/workspace-schedules";
import { type BaseContext, createError, ErrorCodes } from "../orpc";
import { AUTHZ } from "../orpc-authorization";
import { requireOrgIdOrInput } from "../org-scope";
import { authedSkills } from "./cognitive-shared";
import { skillsImprove } from "./cognitive-skill-authoring";
import { requireOwnerAdminWorkItemAuthor } from "./work-items/access-guards";

type ScheduleAction = "paused" | "resumed";

async function controlSkillSchedule(
	context: BaseContext,
	input: { organizationId?: string; id: string },
	action: ScheduleAction,
) {
	const enabled = action === "resumed";
	const orgId = requireOrgIdOrInput(context, input.organizationId);
	const skill = await getSkillEntry(context.db, input.id, orgId);
	if (!skill) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
	const before = await getSkillSchedule(context.db, skill.id, orgId);
	if (!before) {
		throw createError(
			ErrorCodes.NOT_FOUND,
			"Skill has no schedule: declare capabilities.schedule in its manifest first",
			{ code: "SKILL_SCHEDULE_NOT_FOUND", skillId: skill.id },
		);
	}
	const result = (
		changed: boolean,
		scheduleEnabled: boolean,
		next: string,
	) => ({
		skillId: skill.id,
		slug: skill.slug,
		action,
		changed,
		scheduleEnabled,
		nextFireAt: scheduleEnabled ? next : null,
	});
	if (before.enabled === enabled) {
		return result(false, before.enabled, before.nextFireAt);
	}
	let content: string;
	try {
		content = setFactoryScheduleEnabled(skill.content ?? "", enabled);
	} catch (error) {
		throw createError(
			ErrorCodes.BAD_REQUEST,
			`Skill manifest cannot be edited in place: ${error instanceof Error ? error.message : String(error)}`,
			{ code: "SKILL_SCHEDULE_MANIFEST_INVALID", skillId: skill.id },
		);
	}
	const client = createRouterClient({ improve: skillsImprove }, { context });
	await client.improve({
		id: skill.id,
		content,
		revisionReasoning: `${enabled ? "Resume" : "Pause"} the schedule of ${skill.slug}; only capabilities.schedule.enabled changed.`,
	});
	const after = await getSkillSchedule(context.db, skill.id, orgId);
	return result(
		true,
		after?.enabled ?? false,
		after?.nextFireAt ?? before.nextFireAt,
	);
}

export const skillsPauseSchedule = authedSkills.pauseSchedule
	.use(AUTHZ.tedisWrite)
	.handler(({ context, input }) =>
		controlSkillSchedule(context, input, "paused"),
	);

export const skillsResumeSchedule = authedSkills.resumeSchedule
	.use(AUTHZ.tedisWrite)
	.handler(({ context, input }) =>
		controlSkillSchedule(context, input, "resumed"),
	);

export const skillsUpdateSchedule = authedSkills.updateSchedule
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const orgId = requireOrgIdOrInput(context, input.organizationId);
		const skill = await getSkillEntry(context.db, input.id, orgId);
		if (!skill) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
		const before = await getSkillSchedule(context.db, skill.id, orgId);
		const cron = input.cron?.trim();
		const activateDraft =
			input.activateDraft === true && skill.lifecycleState === "draft";
		if (before && (input.createOnly || input.activateDraft))
			throw createError(
				ErrorCodes.CONFLICT,
				"This skill already has a schedule.",
			);
		if (!before && (cron === undefined || input.enabled === false))
			throw createError(
				ErrorCodes.NOT_FOUND,
				"This skill has no schedule yet. Give a cron to add one.",
				{ code: "SKILL_SCHEDULE_NOT_FOUND", skillId: skill.id },
			);
		if (
			input.reportDelivery !== undefined &&
			(context.tediId ||
				context.externalAgentPrincipalId ||
				context.browserAgentSeat)
		)
			throw createError(
				ErrorCodes.FORBIDDEN,
				"Changing report delivery requires a direct human decision.",
			);
		const scheduler =
			!before || input.reportDelivery !== undefined
				? await requireOwnerAdminWorkItemAuthor(
						context,
						orgId,
						"Setting up a skill schedule",
					)
				: undefined;
		if (!before) {
			if (
				(skill.lifecycleState === "draft" && !activateDraft) ||
				skill.lifecycleState === "stale" ||
				skill.lifecycleState === "archived"
			)
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"Turn the skill on before you add a schedule.",
					{ code: "SKILL_NOT_ACTIVE", skillId: skill.id },
				);
			if (!skill.files?.["scripts/workflow.ts"])
				throw createError(
					ErrorCodes.BAD_REQUEST,
					"This skill needs an executable workflow before it can run on a schedule.",
				);
		}
		let delivery: BaseContext["skillReportDelivery"];
		if (input.reportDelivery !== undefined && scheduler) {
			const { authorizeSkillReportDelivery } =
				await import("../../services/skill-report-delivery");
			delivery = {
				skillId: skill.id,
				delivery: input.reportDelivery
					? await authorizeSkillReportDelivery(
							context,
							orgId,
							skill.tediId,
							scheduler,
							input.reportDelivery,
						)
					: null,
			};
		}
		if (cron !== undefined) {
			try {
				nextSkillScheduleFireAt(cron, Date.now());
			} catch (error) {
				throw createError(
					ErrorCodes.BAD_REQUEST,
					`Invalid five-field UTC cron "${cron}": ${error instanceof Error ? error.message : String(error)}`,
					{ code: "SKILL_SCHEDULE_CRON_INVALID", skillId: skill.id },
				);
			}
		}
		const currentSlots = readRunsAt({}, skill.content ?? "");
		const result = (
			changed: boolean,
			row: { cron: string; enabled: boolean; nextFireAt: string },
			runsAt = currentSlots,
		) => ({
			skillId: skill.id,
			slug: skill.slug,
			action: "updated" as const,
			changed,
			cron: row.cron,
			runsAt: runsAt ?? undefined,
			scheduleEnabled: row.enabled,
			nextFireAt: row.enabled ? row.nextFireAt : null,
		});
		const cronChanged = cron !== undefined && cron !== before?.cron;
		const localized = input.runsAt;
		const slotsChanged =
			localized !== undefined &&
			JSON.stringify(localized) !== JSON.stringify(currentSlots);
		// Local slots decide when the skill runs, so a cron alone changes nothing.
		if (before && cronChanged && currentSlots && !localized)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`This schedule runs at local times in ${currentSlots.timeZone}. Give runsAt to change them.`,
				{ code: "SKILL_SCHEDULE_LOCAL_TIMES", skillId: skill.id },
			);
		const enabledChanged =
			before !== undefined &&
			input.enabled !== undefined &&
			input.enabled !== before.enabled;
		if (
			before &&
			!cronChanged &&
			!slotsChanged &&
			!enabledChanged &&
			delivery === undefined
		) {
			return result(false, before);
		}
		let content: string;
		try {
			content = skill.content ?? "";
			if (enabledChanged) {
				content = setFactoryScheduleEnabled(content, input.enabled === true);
			}
			if (before && (cronChanged || slotsChanged)) {
				content = setFactoryScheduleCadence(content, cron, localized);
			} else if (!before && cron !== undefined) {
				content = addSkillSchedule(content, cron, localized);
			}
		} catch (error) {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				`Skill manifest cannot be edited in place: ${error instanceof Error ? error.message : String(error)}`,
				{ code: "SKILL_SCHEDULE_MANIFEST_INVALID", skillId: skill.id },
			);
		}
		const changes = [
			cronChanged ? `cron ${before?.cron ?? "none"} -> ${cron}` : null,
			slotsChanged ? "local run times" : null,
			enabledChanged ? (input.enabled ? "enabled" : "disabled") : null,
			delivery !== undefined ? "report delivery" : null,
		].filter(Boolean);
		const client = createRouterClient(
			{ improve: skillsImprove },
			{
				context: delivery
					? { ...context, skillReportDelivery: delivery }
					: context,
			},
		);
		await client.improve({
			id: skill.id,
			content,
			...(activateDraft ? { lifecycleState: "active", force: true } : {}),
			revisionReasoning: `Update the schedule of ${skill.slug}; changed ${changes.join(", ")}.`,
		});
		const after =
			(await getSkillSchedule(context.db, skill.id, orgId)) ?? before;
		if (!after)
			throw createError(
				ErrorCodes.INTERNAL_SERVER_ERROR,
				"The schedule was not saved. Try again.",
			);
		return result(true, after, localized ?? currentSlots);
	});

export const skillsRemoveSchedule = authedSkills.removeSchedule
	.use(AUTHZ.tedisWrite)
	.handler(async ({ context, input }) => {
		const orgId = requireOrgIdOrInput(context, input.organizationId);
		await requireOwnerAdminWorkItemAuthor(
			context,
			orgId,
			"Removing a skill schedule",
		);
		const skill = await getSkillEntry(context.db, input.id, orgId);
		if (!skill) throw createError(ErrorCodes.NOT_FOUND, "Skill not found");
		const before = await getSkillSchedule(context.db, skill.id, orgId);
		const originalContent = skill.content ?? "";
		let content: string;
		try {
			content = removeFactorySchedule(originalContent);
		} catch {
			throw createError(
				ErrorCodes.BAD_REQUEST,
				"Skill has no valid schedule manifest",
			);
		}
		if (content !== originalContent) {
			const client = createRouterClient(
				{ improve: skillsImprove },
				{ context },
			);
			await client.improve({
				id: skill.id,
				content,
				revisionReasoning: `Remove the schedule of ${skill.slug}.`,
			});
		}
		await deleteSkillSchedule(context.db, skill.id, orgId);
		return {
			skillId: skill.id,
			removed: Boolean(before) || content !== originalContent,
		};
	});
