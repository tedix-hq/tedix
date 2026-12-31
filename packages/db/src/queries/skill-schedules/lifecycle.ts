import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { AuthorizedSkillReportDelivery } from "@tedix/api-contract/schemas/os-workspace-schedules";
import {
	readSkillRunsAt,
	validateSkillSchedulePolicy,
} from "@tedix/api-contract/utils/skill-schedule";
import { nextSkillScheduleFireAt } from "@tedix/api-contract/utils/cron-schedule";
import { and, eq } from "drizzle-orm";
import { parseDocument } from "yaml";
import type { DbClient } from "../../client";
import { skillSchedules } from "../../schema-pg/tables/skills";
import type { SkillEntry, SkillSchedule } from "../../schema/cognitive";
import { toJsonRecord } from "../../utils/json";

export const DEPARTED_TEDI_SCHEDULE_REASON =
	"The tedi's owner is no longer a member. Give the tedi to an active member or invite its owner back, then turn the schedule on.";

/** Persist the pause in the manifest so restoring a skill cannot resume it. */
export function disableSkillScheduleInContent(content: string): string {
	const match = /^(---\r?\n)([\s\S]*?)(\r?\n---(?:\r?\n|$))/.exec(content);
	if (!match) return content;
	const doc = parseDocument(match[2]!);
	if (doc.errors.length) throw new Error("Skill frontmatter is invalid");
	if (!doc.hasIn(["capabilities", "schedule", "cron"])) return content;
	doc.setIn(["capabilities", "schedule", "enabled"], false);
	const newline = match[1]!.includes("\r\n") ? "\r\n" : "\n";
	return (
		match[1] +
		doc.toString().trimEnd().replace(/\n/g, newline) +
		match[3] +
		content.slice(match[0].length)
	);
}

export async function upsertSkillSchedule(
	db: DbClient,
	input: {
		organizationId: string;
		skillId: string;
		tediId: string;
		cron: string;
		params: Record<string, JsonValue>;
		enabled: boolean;
		nextFireAt: string;
		reportDelivery?: AuthorizedSkillReportDelivery | null;
	},
): Promise<SkillSchedule> {
	const now = new Date().toISOString();
	await db
		.insert(skillSchedules)
		.values({
			id: crypto.randomUUID(),
			...input,
			createdAt: now,
			updatedAt: now,
		})
		.onConflictDoUpdate({
			target: skillSchedules.skillId,
			set: {
				organizationId: input.organizationId,
				tediId: input.tediId,
				cron: input.cron,
				params: input.params,
				enabled: input.enabled,
				nextFireAt: input.nextFireAt,
				reportDelivery: input.reportDelivery,
				lastError: null,
				lastBudgetBlockedAt: null,
				lastBudgetBlockedReason: null,
				lastBudgetResetAt: null,
				lastBudgetAdmissionClass: null,
				updatedAt: now,
			},
		});
	const [row] = await db
		.select()
		.from(skillSchedules)
		.where(eq(skillSchedules.skillId, input.skillId))
		.limit(1);
	if (!row) throw new Error("skill schedule upsert did not return a row");
	return row;
}

/**
 * Write the schedule row a skill earns when verified runs promote it out of
 * draft. Drafts get no row, so without this a skill activated by its own runs
 * never fires until someone edits it. A paused row resumes from the manifest; a
 * manifest without a valid schedule or a skill without an owning tedi writes
 * nothing.
 */
export async function insertActivatedSkillSchedule(
	db: DbClient,
	entry: Pick<
		SkillEntry,
		"id" | "organizationId" | "tediId" | "content" | "tags"
	>,
	now: number = Date.now(),
): Promise<boolean> {
	if (!entry.tediId || entry.tags?.includes("workflow-improvement"))
		return false;
	const { schedule, issues } = validateSkillSchedulePolicy(entry.content ?? "");
	if (!schedule || issues.length > 0) return false;
	const timestamp = new Date(now).toISOString();
	const nextFireAt = nextSkillScheduleFireAt(
		schedule.cron,
		now,
		readSkillRunsAt(entry.content ?? ""),
	);
	const inserted = await db
		.insert(skillSchedules)
		.values({
			id: crypto.randomUUID(),
			organizationId: entry.organizationId,
			skillId: entry.id,
			tediId: entry.tediId,
			cron: schedule.cron,
			params: toJsonRecord(schedule.params),
			enabled: schedule.enabled,
			nextFireAt,
			createdAt: timestamp,
			updatedAt: timestamp,
		})
		.onConflictDoUpdate({
			target: skillSchedules.skillId,
			set: {
				enabled: schedule.enabled,
				nextFireAt,
				updatedAt: timestamp,
			},
		})
		.returning({ id: skillSchedules.id });
	return inserted.length > 0;
}

/** Pause an existing timer without discarding its next fire or manifest intent. */
export async function pauseSkillSchedule(
	db: DbClient,
	skillId: string,
	organizationId: string,
	reason?: string,
): Promise<void> {
	await db
		.update(skillSchedules)
		.set({
			enabled: false,
			lastError: reason,
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(skillSchedules.skillId, skillId),
				eq(skillSchedules.organizationId, organizationId),
			),
		);
}

export async function deleteSkillSchedule(
	db: DbClient,
	skillId: string,
	organizationId?: string,
): Promise<void> {
	await db
		.delete(skillSchedules)
		.where(
			and(
				eq(skillSchedules.skillId, skillId),
				organizationId
					? eq(skillSchedules.organizationId, organizationId)
					: undefined,
			),
		);
}
