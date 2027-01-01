/**
 * Tell the owner when a scheduled skill fails or its schedule is paused.
 *
 * Failures need the owner's attention without turning the skill off.
 * The scheduler also pauses a schedule whose skill is not turned on. Each puts
 * one item in the owner's inbox so Activity and Decisions explain what happened.
 *
 * The item goes to the person who owns the skill's tedi, or to the
 * organization owner for a shared tedi. While someone covers the schedule, it
 * goes to that person. An inbox item needs Work context: the
 * Work Item of the failing run, else a project led by the skill's tedi, else
 * the organization's oldest active project.
 */

import { isMember } from "./member-subject";
import { and, asc, desc, eq, gte, isNotNull, or, sql } from "drizzle-orm";
import { skillScheduleRunsAtMostOnceDaily } from "@tedix/api-contract/utils/cron-schedule";
import { plainRunErrorReason } from "@tedix/api-contract/utils/run-error";
import { readSkillRunsAt } from "@tedix/api-contract/utils/skill-schedule";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { DbQueryClient } from "../query-client";
import { activeScheduleCover } from "./skill-schedules/cover";
import { createWorkInteraction } from "./work-items/interaction-creation";
import { jsonRead } from "../core-store/pg-sql";
import { organizationMembers } from "../schema-pg/tables/access";
import {
	skillEntries,
	skillRuns,
	skillSchedules,
	skillUsageEvents,
} from "../schema-pg/tables/skills";
import { tedis } from "../schema-pg/tables/tedis";
import { projects, workItems } from "../schema-pg/tables/work";
import { workInteractions } from "../schema-pg/tables/work-interactions";

/** `metadata.schema` of the "skill stopped" inbox item. */
export const SKILL_STOPPED_SCHEMA = "tedix.skill-stopped.v1";

/**
 * The owner already knows: a notice for this skill is still open, or one was
 * made for this exact run, even if the owner has since dismissed it.
 */
export async function hasSkillFailureNotice(
	db: DbQueryClient,
	input: { organizationId: string; skillId: string; runId: string },
): Promise<boolean> {
	const [notice] = await db
		.select({ id: workInteractions.id })
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, input.organizationId),
				eq(workInteractions.targetType, "user"),
				sql`${jsonRead(workInteractions.metadata, ["schema"])} = ${SKILL_STOPPED_SCHEMA}`,
				sql`${jsonRead(workInteractions.metadata, ["stopCause"])} = 'failed_runs'`,
				sql`${jsonRead(workInteractions.metadata, ["skillId"])} = ${input.skillId}`,
				or(
					eq(workInteractions.status, "open"),
					sql`${jsonRead(workInteractions.metadata, ["runId"])} = ${input.runId}`,
				),
			),
		)
		.limit(1);
	return Boolean(notice);
}

export interface RaiseSkillStoppedNoticeInput {
	organizationId: string;
	skillId: string;
	cause: { kind: "failed_runs"; runId: string } | { kind: "inactive" };
	now: string;
}

type ScheduledFailureStreak = {
	failedRuns: number;
	runId: string;
	lastError: string | null;
	successId: string | null;
	successAt: string | null;
};

export type SkillStoppedNoticeResult =
	| { raised: true; interactionId: string; recipientUserId: string }
	| {
			raised: false;
			reason:
				| "not_scheduled"
				| "schedule_already_off"
				| "below_threshold"
				| "already_told"
				| "no_owner"
				| "no_work_context";
	  };

/** One readable line from a run error: no stack, no line breaks. */
export function plainSkillStopReason(error: string | null | undefined): string {
	const reason = plainRunErrorReason(error);
	if (!reason) return "The run did not say why it failed.";
	return reason.length > 300 ? `${reason.slice(0, 299)}…` : reason;
}

function skillStoppedNoticeText(input: {
	skillId: string;
	title: string;
	streak: ScheduledFailureStreak | null;
}): { subject: string; prompt: string } {
	const name = `“${input.title.trim().slice(0, 120)}”`;
	if (input.streak) {
		const { failedRuns, lastError, runId } = input.streak;
		const runs =
			failedRuns === 1 ? "a failed run" : `${failedRuns} failed runs in a row`;
		return {
			subject: `${name} needs review after ${runs}`,
			prompt: `${name} remains on after ${runs}.\n\n- Reason: ${plainSkillStopReason(lastError)}\n\n[Open the failed run](/work/runs/${encodeURIComponent(runId)}) to review it and run it again.`,
		};
	}
	// A Markdown link survives the card's text cleaning; a bare id would not.
	const next = `What to do next: [open the skill](/skills/${input.skillId}), fix what stopped it, and run it once to test. After a successful run, open its Schedule page and turn the schedule back on if it is still off.`;
	return {
		subject: `The schedule of ${name} was paused because the skill is not turned on`,
		prompt: `Tedix paused the schedule of ${name} because the skill is a draft or was switched off. Its scheduled runs have stopped.\n\n${next}`,
	};
}

/** Count only scheduled executions; a successful rerun also ends the streak. */
async function readScheduledFailureStreak(
	db: DbQueryClient,
	input: RaiseSkillStoppedNoticeInput,
	threshold: number,
): Promise<ScheduledFailureStreak | null> {
	const scope = and(
		eq(skillUsageEvents.organizationId, input.organizationId),
		eq(skillUsageEvents.skillId, input.skillId),
		eq(skillUsageEvents.source, "workflow_run"),
	);
	const newestFirst = [
		desc(skillUsageEvents.createdAt),
		desc(skillUsageEvents.id),
	];
	const success = db.$with("last_success").as(
		db
			.select({
				id: skillUsageEvents.id,
				createdAt: skillUsageEvents.createdAt,
			})
			.from(skillUsageEvents)
			.where(and(scope, eq(skillUsageEvents.outcome, "success")))
			.orderBy(...newestFirst)
			.limit(1),
	);
	const failures = await db
		.with(success)
		.select({
			runId: skillUsageEvents.runId,
			lastError: skillUsageEvents.error,
			successId: sql<string | null>`${success.id}`.as("success_id"),
			successAt: sql<string | null>`${success.createdAt}`.as("success_at"),
		})
		.from(skillUsageEvents)
		.innerJoin(
			skillRuns,
			and(
				eq(skillRuns.id, skillUsageEvents.runId),
				eq(skillRuns.organizationId, skillUsageEvents.organizationId),
				eq(skillRuns.skillId, skillUsageEvents.skillId),
				eq(skillRuns.createdBy, "schedule"),
			),
		)
		.leftJoin(success, sql`true`)
		.where(
			and(
				scope,
				eq(skillUsageEvents.outcome, "failure"),
				eq(skillUsageEvents.executionEpoch, 0),
				sql`(${success.id} IS NULL OR (${skillUsageEvents.createdAt}, ${skillUsageEvents.id}) > (${success.createdAt}, ${success.id}))`,
			),
		)
		.orderBy(...newestFirst)
		.limit(threshold);
	const latest = failures[0];
	return latest && failures.length === threshold
		? { ...latest, failedRuns: threshold }
		: null;
}

async function failureNoticeId(
	skillId: string,
	successId: string | null,
	coverUserId: string | undefined,
) {
	// A stable primary key also deduplicates concurrent recorders in one streak.
	// A cover is told once even when the streak was already reported.
	const hash = await sha256Hex(
		JSON.stringify([
			SKILL_STOPPED_SCHEMA,
			skillId,
			successId,
			...(coverUserId ? [coverUserId] : []),
		]),
	);
	return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-8${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
}

/** The tedi's owner when there is one, else the organization owner. */
export async function resolveRecipient(
	db: DbQueryClient,
	organizationId: string,
	tediOwnerSubject: string | null,
): Promise<string | null> {
	const activeHuman = and(
		eq(organizationMembers.organizationId, organizationId),
		eq(organizationMembers.status, "active"),
		eq(organizationMembers.kind, "human"),
		isNotNull(organizationMembers.userId),
	);
	if (tediOwnerSubject) {
		const [owner] = await db
			.select({ userId: organizationMembers.userId })
			.from(organizationMembers)
			.where(
				and(
					activeHuman,
					isMember(organizationMembers.userId, tediOwnerSubject),
				),
			)
			.limit(1);
		if (owner?.userId) return owner.userId;
	}
	const [orgOwner] = await db
		.select({ userId: organizationMembers.userId })
		.from(organizationMembers)
		.where(and(activeHuman, eq(organizationMembers.role, "owner")))
		.orderBy(asc(organizationMembers.id))
		.limit(1);
	return orgOwner?.userId ?? null;
}

/** Where an owner notice is filed; see the note at the top. */
export async function resolveWorkContext(
	db: DbQueryClient,
	input: { organizationId: string; tediId?: string; runId?: string | null },
): Promise<{ workItemId: string } | { projectId: string } | null> {
	if (input.runId) {
		const [run] = await db
			.select({ workItemId: workItems.id })
			.from(skillRuns)
			.innerJoin(
				workItems,
				and(
					eq(workItems.orgId, input.organizationId),
					eq(workItems.id, skillRuns.workItemId),
				),
			)
			.where(
				and(
					eq(skillRuns.id, input.runId),
					eq(skillRuns.organizationId, input.organizationId),
				),
			)
			.limit(1);
		if (run) return { workItemId: run.workItemId };
	}
	const [project] = await db
		.select({ id: projects.id })
		.from(projects)
		.where(
			and(
				eq(projects.orgId, input.organizationId),
				eq(projects.status, "active"),
				// The private agent-review project is not a place for owner notices.
				sql`${jsonRead(projects.metadata, ["agentReviewTriage"], "json")} IS NULL`,
			),
		)
		.orderBy(
			sql`CASE WHEN ${projects.leadTediId} = ${input.tediId ?? null} THEN 0 ELSE 1 END`,
			asc(projects.createdAt),
			asc(projects.id),
		)
		.limit(1);
	return project ? { projectId: project.id } : null;
}

/**
 * Put one item in the owner's inbox per failure streak or scheduler pause.
 */
export async function raiseSkillStoppedNotice(
	db: DbQueryClient,
	input: RaiseSkillStoppedNoticeInput,
): Promise<SkillStoppedNoticeResult> {
	const [row] = await db
		.select({
			scheduleEnabled: skillSchedules.enabled,
			scheduleLastFireAt: skillSchedules.lastFireAt,
			cron: skillSchedules.cron,
			skillTitle: skillEntries.title,
			skillSlug: skillEntries.slug,
			skillContent: skillEntries.content,
			tediId: skillSchedules.tediId,
			tediOwnerSubject: tedis.ownerUserId,
			coverUserId: skillSchedules.coverUserId,
			coverUntil: skillSchedules.coverUntil,
		})
		.from(skillSchedules)
		.innerJoin(
			skillEntries,
			and(
				eq(skillEntries.id, skillSchedules.skillId),
				eq(skillEntries.organizationId, skillSchedules.organizationId),
			),
		)
		.leftJoin(
			tedis,
			and(
				eq(tedis.id, skillSchedules.tediId),
				eq(tedis.organizationId, skillSchedules.organizationId),
			),
		)
		.where(
			and(
				eq(skillSchedules.skillId, input.skillId),
				eq(skillSchedules.organizationId, input.organizationId),
			),
		)
		.limit(1);
	if (!row) return { raised: false, reason: "not_scheduled" };
	// A schedule someone already turned off did not stop by itself.
	if (input.cause.kind === "failed_runs" && !row.scheduleEnabled)
		return { raised: false, reason: "schedule_already_off" };

	const streak =
		input.cause.kind === "failed_runs"
			? await readScheduledFailureStreak(
					db,
					input,
					skillScheduleRunsAtMostOnceDaily(
						row.cron,
						readSkillRunsAt(row.skillContent ?? ""),
					)
						? 1
						: 3,
				)
			: null;
	if (input.cause.kind === "failed_runs" && streak?.runId !== input.cause.runId)
		return { raised: false, reason: "below_threshold" };
	const cover = await activeScheduleCover(
		db,
		input.organizationId,
		row,
		input.now,
	);
	const id = streak
		? await failureNoticeId(input.skillId, streak.successId, cover?.userId)
		: crypto.randomUUID();
	const recipientUserId =
		cover?.userId ??
		(await resolveRecipient(db, input.organizationId, row.tediOwnerSubject));
	const [previous] = await db
		.select({
			status: workInteractions.status,
			createdAt: workInteractions.createdAt,
		})
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, input.organizationId),
				// target_type keeps this on idx_work_interactions_target_status.
				eq(workInteractions.targetType, "user"),
				sql`${jsonRead(workInteractions.metadata, ["schema"])} = ${SKILL_STOPPED_SCHEMA}`,
				sql`${jsonRead(workInteractions.metadata, ["skillId"])} = ${input.skillId}`,
				// Telling a cover does not tell the usual person, or the reverse.
				// Without a cover, a streak is matched by its id below.
				(cover || !streak) && recipientUserId
					? eq(workInteractions.targetId, recipientUserId)
					: undefined,
				streak
					? or(
							eq(workInteractions.id, id),
							// Keep notices issued by the previous implementation for this streak.
							and(
								sql`${jsonRead(workInteractions.metadata, ["stopCause"])} = 'failed_runs'`,
								sql`${jsonRead(workInteractions.metadata, ["failureStreak"])} IS NULL`,
								streak.successAt
									? gte(workInteractions.createdAt, streak.successAt)
									: undefined,
							),
						)
					: undefined,
			),
		)
		.orderBy(desc(workInteractions.createdAt))
		.limit(1);
	if (
		previous &&
		(streak ||
			previous.status === "open" ||
			previous.createdAt >= (row.scheduleLastFireAt ?? ""))
	)
		return { raised: false, reason: "already_told" };

	if (!recipientUserId) return { raised: false, reason: "no_owner" };
	const context = await resolveWorkContext(db, {
		organizationId: input.organizationId,
		tediId: row.tediId,
		runId: streak?.runId,
	});
	if (!context) return { raised: false, reason: "no_work_context" };

	const text = skillStoppedNoticeText({
		skillId: input.skillId,
		title: row.skillTitle,
		streak,
	});
	const created = await createWorkInteraction(db, {
		id,
		orgId: input.organizationId,
		...context,
		kind: "coordination",
		subject: text.subject,
		prompt: cover
			? `${text.prompt}\n\nYou are covering this schedule until ${cover.until.slice(0, 10)}. Accounts and approvals stay with the people who had them.`
			: text.prompt,
		creator: { type: "system", id: "tedix" },
		targetType: "user",
		targetId: recipientUserId,
		metadata: {
			schema: SKILL_STOPPED_SCHEMA,
			skillId: input.skillId,
			skillSlug: row.skillSlug,
			tediId: row.tediId,
			stopCause: input.cause.kind,
			...(streak
				? {
						failedRuns: streak.failedRuns,
						runId: streak.runId,
						failureStreak: true,
					}
				: {}),
			triage: { status: "ok", urgency: "now" },
		},
		now: input.now,
	});
	return { raised: true, interactionId: created.id, recipientUserId };
}
