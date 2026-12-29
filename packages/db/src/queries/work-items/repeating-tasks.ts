/**
 * Tasks for people that repeat. The rule sits on the open copy, so there is
 * never more than one: completing it files the next, and a day that passes
 * unanswered moves the same copy to the newest due day.
 */
import {
	currentRepeatDay,
	dayIn,
	moveDay,
	nextRepeatDay,
	taskRepeat,
} from "@tedix/api-contract/utils/task-repeat";
import { and, asc, eq, gt, isNotNull, isNull, ne, or, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import { workItems } from "../../schema-pg/tables/work";
import { type WorkItem, workItemStoredColumns } from "../../schema/work-items";
import { getProjectByIdForOrganization } from "../projects/crud";
import { selectedStoredColumns } from "./factory-state";
import { normalizeWorkItemRow } from "./normalization";
import { resolveWorkItemPurpose } from "./purpose";
import { REPEATING_TASK_ACTOR } from "./repeating-task-actor";
import { acceptWorkItem } from "./work-item-accept";
import { createWorkItem } from "./work-item-create";
import { getWorkItemsByIds } from "./work-item-reads";
import { updateWorkItemSpecification } from "./work-item-specification";

const DAY_MS = 86_400_000;
const PAGE = 200;
const repeats = sql`jsonb_typeof(${workItems.metadata} -> 'repeats') = 'object'`;

/** One copy has one next copy: its id follows from the copy before it. */
async function nextCopyId(workItemId: string): Promise<string> {
	const digest = new Uint8Array(
		await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(`repeating-task:${workItemId}`),
		),
	).slice(0, 16);
	digest[6] = (digest[6]! & 0x0f) | 0x80;
	digest[8] = (digest[8]! & 0x3f) | 0x80;
	const hex = [...digest].map((byte) => byte.toString(16).padStart(2, "0"));
	return [
		hex.slice(0, 4),
		hex.slice(4, 6),
		hex.slice(6, 8),
		hex.slice(8, 10),
		hex.slice(10),
	]
		.map((part) => part.join(""))
		.join("-");
}

/** The start date keeps its distance from the due date. */
function movedStart(item: WorkItem, due: string): string | undefined {
	if (!item.startAt || !item.dueDate) return undefined;
	const lead =
		(Date.parse(item.dueDate.slice(0, 10)) -
			Date.parse(item.startAt.slice(0, 10))) /
		DAY_MS;
	return `${moveDay(due, -Math.max(0, lead))}T00:00:00.000Z`;
}

/** Files and accepts the next copy of a completed repeating task, once. */
export async function fileNextCopy(
	db: DbClient,
	done: WorkItem,
	now: Date,
): Promise<WorkItem | null> {
	const repeat = taskRepeat(done.metadata);
	if (
		!repeat ||
		done.disposition !== "completed" ||
		done.executorType !== "human" ||
		!done.acceptanceContract
	)
		return null;
	const project = done.projectId
		? await getProjectByIdForOrganization(db, done.orgId, done.projectId)
		: null;
	if (project && project.status !== "active") return null;
	const id = await nextCopyId(done.id);
	const createdAt = now.toISOString();
	let [next] = await getWorkItemsByIds(db, { orgId: done.orgId, ids: [id] });
	if (!next) {
		const today = dayIn(repeat.timeZone, now);
		const due = done.dueDate?.slice(0, 10);
		// Done early or on time, the next one follows the due day; done late, today.
		const after = "cron" in repeat && due && due > today ? due : today;
		const dueDate = nextRepeatDay(repeat, after);
		const purpose = await resolveWorkItemPurpose(db, {
			orgId: done.orgId,
			now: createdAt,
			objectiveId: done.objectiveId ?? undefined,
			workClass:
				done.objectiveId || !done.workClass || done.workClass === "objective"
					? undefined
					: done.workClass,
			project: project
				? { key: project.key, objectiveId: project.objectiveId }
				: null,
		});
		const inWorkspace = done.sourceIntentId?.match(
			/^workspace:[^:]+:task:/,
		)?.[0];
		try {
			next = await createWorkItem(db, {
				id,
				orgId: done.orgId,
				createdBy: REPEATING_TASK_ACTOR,
				title: done.title,
				description: done.description ?? undefined,
				workKind: done.workKind,
				riskLevel: done.riskLevel,
				reviewPolicy: done.reviewPolicy,
				approvalReviewerId: done.reviewerId ?? undefined,
				requiredCapabilities: done.requiredCapabilities,
				requiredAuthorities: done.requiredAuthorities,
				priority: done.priority,
				accountableOwnerType: done.accountableOwnerType ?? undefined,
				accountableOwnerId: done.accountableOwnerId ?? undefined,
				stewardType: done.stewardType ?? undefined,
				stewardId: done.stewardId ?? undefined,
				objectiveId: purpose.objectiveId ?? undefined,
				workClass: purpose.workClass,
				purposeExceptionExpiresAt:
					purpose.purposeExceptionExpiresAt ?? undefined,
				projectId: done.projectId ?? undefined,
				executorType: "human",
				executorId: done.executorId ?? "human",
				sourceIntentId: inWorkspace ? `${inWorkspace}${id}` : undefined,
				dueDate,
				startAt: movedStart(done, dueDate),
				durationDays: done.durationDays ?? undefined,
				metadata: {
					repeats: repeat,
					repeatsSetBy: done.metadata?.repeatsSetBy ?? null,
					repeatOf: done.id,
				},
				createdAt,
			});
		} catch (error) {
			// Two completions at the same moment: the other one filed it.
			[next] = await getWorkItemsByIds(db, { orgId: done.orgId, ids: [id] });
			if (!next) throw error;
		}
	}
	if (next.disposition !== "proposed") return next;
	return await acceptWorkItem(db, {
		orgId: next.orgId,
		workItemId: next.id,
		acceptanceContract: {
			version: 1,
			doneLooksLike: done.acceptanceContract.doneLooksLike,
		},
		actor: REPEATING_TASK_ACTOR,
		acceptedAt: createdAt,
		expectedWorkItemVersion: next.version,
		allowMissingProject: !next.projectId,
	});
}

/** Moves a missed open copy to the day it is due now. */
async function catchUp(
	db: DbQueryClient,
	item: WorkItem,
	now: Date,
): Promise<boolean> {
	const repeat = taskRepeat(item.metadata);
	const due = item.dueDate?.slice(0, 10);
	if (!repeat || !due) return false;
	const current = currentRepeatDay(repeat, due, dayIn(repeat.timeZone, now));
	if (current === due) return false;
	await updateWorkItemSpecification(db, {
		orgId: item.orgId,
		workItemId: item.id,
		actor: REPEATING_TASK_ACTOR,
		expectedWorkItemVersion: item.version,
		dueDate: current,
		startAt: movedStart(item, current),
		updatedAt: now.toISOString(),
	});
	return true;
}

/**
 * Across organizations: moves missed copies on, and files the next copy of any
 * completed one that has none yet (a task can also be completed by an agent, or
 * the first try can fail).
 */
export async function continueRepeatingTasks(
	db: DbClient,
	now: Date,
): Promise<{ moved: number; filed: number; failed: number }> {
	const counts = { moved: 0, filed: 0, failed: 0 };
	const since = new Date(now.getTime() - 2 * DAY_MS).toISOString();
	let afterId: string | undefined;
	for (;;) {
		const rows = await db
			.select(selectedStoredColumns(workItems, workItemStoredColumns))
			.from(workItems)
			.where(
				and(
					repeats,
					eq(workItems.executorType, "human"),
					or(
						and(
							eq(workItems.disposition, "accepted"),
							isNull(workItems.handedInAt),
							isNotNull(workItems.dueDate),
						),
						and(
							eq(workItems.disposition, "completed"),
							gt(workItems.completedAt, since),
						),
					),
					afterId ? gt(workItems.id, afterId) : undefined,
				),
			)
			.orderBy(asc(workItems.id))
			.limit(PAGE);
		const items = rows.map(normalizeWorkItemRow);
		const finished = items.filter((item) => item.disposition === "completed");
		const nextIds = new Map(
			await Promise.all(
				finished.map(
					async (item) => [item.id, await nextCopyId(item.id)] as const,
				),
			),
		);
		const settled = new Set<string>();
		for (const orgId of new Set(finished.map((item) => item.orgId)))
			for (const next of await getWorkItemsByIds(db, {
				orgId,
				ids: finished
					.filter((item) => item.orgId === orgId)
					.map((item) => nextIds.get(item.id)!),
			}))
				if (next.disposition !== "proposed") settled.add(next.id);
		for (const item of items) {
			try {
				if (item.disposition === "accepted") {
					if (await catchUp(db, item, now)) counts.moved += 1;
				} else if (!settled.has(nextIds.get(item.id)!)) {
					if (await fileNextCopy(db, item, now)) counts.filed += 1;
				}
			} catch (error) {
				// The next tick tries again; one task never holds up the others.
				counts.failed += 1;
				console.warn("[repeating-tasks] could not continue a task", {
					workItemId: item.id,
					error: error instanceof Error ? error.name : "unknown",
				});
			}
		}
		if (rows.length < PAGE) return counts;
		afterId = items.at(-1)!.id;
	}
}

/** Open repeating tasks of one organization, soonest first. */
export async function listRepeatingTasks(
	db: DbQueryClient,
	params: {
		orgId: string;
		excludeProjectId?: string;
		limit: number;
		offset: number;
	},
): Promise<WorkItem[]> {
	const rows = await db
		.select(selectedStoredColumns(workItems, workItemStoredColumns))
		.from(workItems)
		.where(
			and(
				repeats,
				eq(workItems.orgId, params.orgId),
				eq(workItems.executorType, "human"),
				eq(workItems.disposition, "accepted"),
				params.excludeProjectId
					? or(
							isNull(workItems.projectId),
							ne(workItems.projectId, params.excludeProjectId),
						)
					: undefined,
			),
		)
		.orderBy(asc(workItems.dueDate), asc(workItems.id))
		.limit(params.limit)
		.offset(params.offset);
	return rows.map(normalizeWorkItemRow);
}
