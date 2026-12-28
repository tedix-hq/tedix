import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { withoutQuotedAnswers } from "@tedix/api-contract/utils/quoted-billing-answers";
import type { DbQueryClient } from "../../query-client";
import type { WorkItemAcceptanceContract } from "../../schema/work-items";
import { withheldRecords } from "../../schema-pg/tables/platform";

interface TaskText {
	title?: string;
	description?: string | null;
	rootGoal?: string | null;
	doneLooksLike?: string;
	acceptanceContract?: WorkItemAcceptanceContract | null;
}

const TEXTS = ["title", "description", "rootGoal"] as const;

/** The task's texts as they are stored: a quoted billing answer without figures. */
export function withoutAnswersIn<T extends TaskText>(task: T) {
	const next: TaskText = {};
	for (const field of TEXTS)
		if (task[field]) next[field] = withoutQuotedAnswers(task[field]);
	if (task.doneLooksLike)
		next.doneLooksLike = withoutQuotedAnswers(task.doneLooksLike, true);
	if (task.acceptanceContract)
		next.acceptanceContract = withoutQuotedAnswers(
			task.acceptanceContract as unknown as JsonValue,
			true,
		) as unknown as WorkItemAcceptanceContract;
	return next as Partial<T>;
}

/**
 * Keeps a task's texts where only operators read them, when storing the task
 * takes figures out of them. Batch the statement with that write.
 */
export function keepTaskText(
	db: DbQueryClient,
	task: TaskText & { id: string; orgId: string; createdAt: string },
	now: string,
) {
	const kept = Object.entries(withoutAnswersIn(task)).flatMap(
		([field, value]) => {
			const original = task[field as keyof TaskText];
			return value === original
				? []
				: [[field, original as JsonValue] as const];
		},
	);
	if (!kept.length) return [];
	return [
		db.insert(withheldRecords).values({
			id: `task_text:${crypto.randomUUID()}`,
			organizationId: task.orgId,
			source: "task_text",
			sourceKey: task.id,
			record: Object.fromEntries(kept),
			sourceCreatedAt: task.createdAt,
			withheldAt: now,
		}),
	];
}
