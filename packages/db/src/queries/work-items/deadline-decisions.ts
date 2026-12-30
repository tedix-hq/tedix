import { and, eq, inArray, notExists, sql } from "drizzle-orm";
import { DEFAULT_DECK_ROUTING } from "@tedix/api-contract/schemas/os-decision-deck";
import { jsonRead } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { workItems } from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import { buildWorkItemListOrder } from "./work-item-list-clauses";

export function buildDeadlineDecisionCandidates(
	db: DbQueryClient,
	owner: { orgId: string; userId: string; projectId?: string },
	now: Date,
) {
	const deadline = sql<string>`coalesce(${workItems.deadline}, ${workItems.dueDate})`;
	const dueAt = sql<string>`case
		when length(${deadline}) = 10 then ${deadline} || 'T23:59:59Z'
		else ${deadline}
	end`;
	// Older rows can contain free text. Guard the cast so one bad date cannot
	// break the refresh. Date.parse truncates sub-millisecond digits.
	const timestamp = sql`regexp_replace(${dueAt}, '([.][0-9]{3})[0-9]+', '\\1')`;
	const instant = sql`case when ${dueAt} ~ '[0-9]'
		and pg_input_is_valid(${timestamp}, 'timestamptz')
		then ${timestamp}::timestamptz end`;
	const windowMs = DEFAULT_DECK_ROUTING.deadlineWindowHours * 3_600_000;
	const from = new Date(now.getTime() - windowMs).toISOString();
	const through = new Date(now.getTime() + windowMs).toISOString();
	const supplied = jsonRead(workItems.metadata, ["deadlineDecision"], "json");
	// A saved deadline card suppresses another one even after it was resolved,
	// and even if it was prepared manually with a different interaction ID.
	const savedCard = db
		.select({ one: sql`1` })
		.from(workInteractions)
		.where(
			and(
				eq(workInteractions.orgId, owner.orgId),
				eq(workInteractions.workItemId, workItems.id),
				eq(workInteractions.targetType, "user"),
				eq(workInteractions.targetId, owner.userId),
				sql`${workInteractions.source} = 'deadline-decisions'`,
				sql`${jsonRead(workInteractions.metadata, ["deadlineKey"])} = ${workItems.id} || ':' || ${deadline}`,
			),
		);

	return db
		.select({
			id: workItems.id,
			title: workItems.title,
			description: workItems.description,
			deadline: deadline.as("source_deadline"),
			dueAt: dueAt.as("deadline_due_at"),
			deadlineDecision: supplied.as("deadline_decision"),
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, owner.orgId),
				eq(workItems.accountableOwnerType, "user"),
				eq(workItems.accountableOwnerId, owner.userId),
				owner.projectId === undefined
					? undefined
					: eq(workItems.projectId, owner.projectId),
				inArray(workItems.disposition, ["proposed", "accepted"]),
				sql`nullif(${workItems.reviewOfWorkItemId}, '') is null`,
				sql`coalesce(${jsonRead(workItems.metadata, ["reviewStep"])}, '') not in ('check', 'fix')`,
				sql`(${workItems.executorType} is distinct from 'human'
					or ${supplied} not in ('null'::jsonb, 'false'::jsonb, '0'::jsonb, '""'::jsonb))`,
				sql`${instant} between ${from}::timestamptz and ${through}::timestamptz`,
				notExists(savedCard),
			),
		)
		.orderBy(...buildWorkItemListOrder(db, {}));
}
