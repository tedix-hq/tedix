import { coreTable } from "../../core-store/client";
import { workAttemptSteps as d1WorkAttemptSteps } from "../../schema/work-attempt-activity";
import { anyIds } from "../../core-store/pg-sql";
import { workAttemptMessages } from "../../schema-pg/core";
import { and, desc, eq, isNull, or } from "drizzle-orm";
import { getLogStores } from "../../log-stores";
import type { DbQueryClient } from "../../query-client";
import {
	type WorkAttemptMessageRow,
	type WorkAttemptStepRow,
} from "../../schema/work-attempt-activity";
import type { WorkAttempt } from "../../schema/work-attempts";
import { isWorkAttemptHistorySettled } from "./attempt-step-archive";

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

	const readLastSteps = (
		store: DbQueryClient,
		targets: AgentRunActivityTarget[],
	) => {
		// Attempt steps also live in the D1 log partitions.
		const workAttemptSteps = coreTable(store, d1WorkAttemptSteps);
		const [first, ...rest] = targets.flatMap(({ attempt, workItem }) =>
			attempt
				? [
						store
							.select({
								stepAttemptId: workAttemptSteps.attemptId,
								seq: workAttemptSteps.seq,
								at: workAttemptSteps.at,
								kind: workAttemptSteps.kind,
								text: workAttemptSteps.text,
							})
							.from(workAttemptSteps)
							.where(
								and(
									eq(workAttemptSteps.attemptId, attempt.id),
									eq(workAttemptSteps.workItemId, workItem.id),
									eq(workAttemptSteps.orgId, orgId),
								),
							)
							.orderBy(desc(workAttemptSteps.seq))
							.limit(1),
					]
				: [],
		);
		return first ? store.batch([first, ...rest]) : [];
	};
	const coreSteps = await readLastSteps(db, selected);
	const settled = selected.filter(
		({ attempt }) => attempt && isWorkAttemptHistorySettled(attempt),
	);
	const archived = settled.length
		? await Promise.all(
				(getLogStores(db)?.partitions ?? []).map(({ db: partition }) =>
					readLastSteps(partition, settled),
				),
			)
		: [];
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
