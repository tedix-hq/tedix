import { coreTable } from "@tedix/db/core-store/client";
import { coreDb } from "@tedix/db/core-store/scope";
import { mcpTasks as taskTable } from "@tedix/db/schema/mcp-tasks";
import { toJsonRecord, toJsonValue } from "@tedix/db/utils/json";
import { and, eq } from "drizzle-orm";
import { genericTaskMatch } from "../mcp/generic-task-store";

export type TaskKey = Parameters<typeof genericTaskMatch>[1];

export interface JsonRpcErrorObject {
	code: number;
	message: string;
	data?: unknown;
}

export type DispatchOutcome =
	| { kind: "completed"; result: Record<string, unknown> }
	| { kind: "failed"; error: JsonRpcErrorObject }
	| { kind: "cancelled" }
	// The row vanished or was already terminal. A retry must leave it alone.
	| { kind: "noop" };

export function isTerminalTaskStatus(status: string): boolean {
	return (
		status === "completed" || status === "failed" || status === "cancelled"
	);
}

export async function loadWorkflowTask(
	env: CloudflareEnv,
	taskId: string,
	taskRowId: string,
	orgId: string,
) {
	const db = coreDb(env);
	const mcpTasks = coreTable(db, taskTable);
	const [row] = await db
		.select({
			id: mcpTasks.id,
			taskId: mcpTasks.taskId,
			status: mcpTasks.status,
			cancelRequestedAt: mcpTasks.cancelRequestedAt,
			orgId: mcpTasks.orgId,
			appId: mcpTasks.appId,
		})
		.from(mcpTasks)
		.where(
			and(
				eq(mcpTasks.taskId, taskId),
				eq(mcpTasks.orgId, orgId),
				eq(mcpTasks.id, taskRowId),
			),
		)
		.limit(1);
	return row ?? null;
}

export async function loadTaskForDispatch(env: CloudflareEnv, task: TaskKey) {
	const db = coreDb(env);
	const mcpTasks = coreTable(db, taskTable);
	const [row] = await db
		.select({
			status: mcpTasks.status,
			cancelRequestedAt: mcpTasks.cancelRequestedAt,
			orgId: mcpTasks.orgId,
			toolName: mcpTasks.toolName,
			inputRequests: mcpTasks.inputRequests,
		})
		.from(mcpTasks)
		.where(genericTaskMatch(mcpTasks, task))
		.limit(1);
	return row;
}

export async function writeTerminalTask(
	env: CloudflareEnv,
	task: TaskKey,
	outcome: DispatchOutcome,
): Promise<void> {
	const db = coreDb(env);
	const mcpTasks = coreTable(db, taskTable);
	const now = new Date().toISOString();
	if (outcome.kind === "noop") return;
	if (outcome.kind === "cancelled") {
		// Pre-dispatch cancellation — no side effect ran.
		await db
			.update(mcpTasks)
			.set({ status: "cancelled", updatedAt: now })
			.where(genericTaskMatch(mcpTasks, task));
		return;
	}
	// A cancel that arrived during dispatch wins. Re-read in the terminal
	// step so a read failure cannot cause the dispatch to run again.
	const [fresh] = await db
		.select({ cancelRequestedAt: mcpTasks.cancelRequestedAt })
		.from(mcpTasks)
		.where(genericTaskMatch(mcpTasks, task))
		.limit(1);
	if (fresh?.cancelRequestedAt) {
		await db
			.update(mcpTasks)
			.set({ status: "cancelled", updatedAt: now })
			.where(genericTaskMatch(mcpTasks, task));
		return;
	}
	if (outcome.kind === "completed") {
		await db
			.update(mcpTasks)
			.set({
				status: "completed",
				result: toJsonRecord(outcome.result),
				updatedAt: now,
			})
			.where(genericTaskMatch(mcpTasks, task));
		return;
	}
	await db
		.update(mcpTasks)
		.set({
			status: "failed",
			error: {
				code: outcome.error.code,
				message: outcome.error.message,
				...(outcome.error.data === undefined
					? {}
					: { data: toJsonValue(outcome.error.data) }),
			},
			updatedAt: now,
		})
		.where(genericTaskMatch(mcpTasks, task));
}
