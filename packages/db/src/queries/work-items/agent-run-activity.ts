import { anyIds } from "../../core-store/pg-sql";
import { workAttemptMessages } from "../../schema-pg/tables/work";
import { and, eq, isNull, or } from "drizzle-orm";
import { getLogStores } from "../../log-stores";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkAttemptMessageRow,
	type WorkAttemptStepRow,
} from "../../schema/work-attempt-activity";
import type { WorkAttempt } from "../../schema/work-attempts";
import {
	isWorkAttemptHistorySettled,
	workAttemptStepQueries,
} from "./attempt-step-archive";
import { partitionAttemptStepQueries } from "./attempt-step-partitions";

interface AgentRunActivityTarget {
	workItem: { id: string };
	attempt: Pick<
		WorkAttempt,
		"id" | "runtimeState" | "outcome" | "finishedAt"
	> | null;
}

type LastStep = Pick<WorkAttemptStepRow, "seq" | "at" | "kind" | "text">;

export async function readAgentRunActivity(
	db: DbQueryClient,
	orgId: string,
	selected: AgentRunActivityTarget[],
) {
	const attemptIds = selected.flatMap(({ attempt }) =>
		attempt ? [attempt.id] : [],
	);
	const lastSteps = new Map<string, LastStep>();
	const messages = new Map<string, WorkAttemptMessageRow[]>();
	if (attemptIds.length === 0) return { lastSteps, messages };

	const stepScopes = (targets: AgentRunActivityTarget[]) =>
		targets.flatMap(({ attempt, workItem }) =>
			attempt
				? [{ orgId, workItemId: workItem.id, attemptId: attempt.id }]
				: [],
		);
	const [firstCore, ...restCore] = stepScopes(selected).map((scope) =>
		workAttemptStepQueries(db, scope).last(),
	);
	const coreSteps = firstCore ? await db.batch([firstCore, ...restCore]) : [];
	const settled = stepScopes(
		selected.filter(
			({ attempt }) => attempt && isWorkAttemptHistorySettled(attempt),
		),
	);
	const archived = await Promise.all(
		(getLogStores(db)?.partitions ?? []).map(({ db: partition }) => {
			const [first, ...rest] = settled.map((scope) =>
				partitionAttemptStepQueries(partition, scope).last(),
			);
			return first ? partition.batch([first, ...rest]) : [];
		}),
	);
	for (const [row] of [coreSteps, ...archived].flat()) {
		if (!row) continue;
		const { stepAttemptId, ...step } = row;
		const current = lastSteps.get(stepAttemptId);
		if (!current || step.seq > current.seq) lastSteps.set(stepAttemptId, step);
	}
	const waiting = await db
		.select()
		.from(workAttemptMessages)
		.where(
			and(
				eq(workAttemptMessages.orgId, orgId),
				// bound-params: one Attempt per listed run, and the list limit is at most 50.
				anyIds(workAttemptMessages.attemptId, attemptIds),
				or(
					eq(workAttemptMessages.kind, "stop"),
					isNull(workAttemptMessages.appliedAt),
				),
			),
		);
	for (const message of waiting)
		messages.set(message.attemptId, [
			...(messages.get(message.attemptId) ?? []),
			message,
		]);
	return { lastSteps, messages };
}
