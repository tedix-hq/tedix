import {
	WorkflowEntrypoint,
	type WorkflowEvent,
	type WorkflowStep,
} from "cloudflare:workers";

import { withCoreStore } from "@tedix/db/core-store/scope";
import { getGenericTaskState } from "../mcp/generic-task-store";
import { publishMcpTaskNotification } from "../subscription-publisher";
import { dispatchGenericTask } from "./generic-task-dispatch";
import {
	isTerminalTaskStatus,
	loadWorkflowTask,
	writeTerminalTask,
} from "./generic-task-workflow-store";

export interface GenericTasksWorkflowParams {
	/** Public MCP task id (`generic-<uuid>`) — the protocol handle. */
	taskId: string;
	/** Internal row id and organization that bind the handle to one row. */
	taskRowId: string;
	orgId: string;
}

/**
 * Runs config-driven async MCP tools out of band. The request path writes a
 * working task with its input, execution config and caller identity references;
 * clients read the persisted status and result through `tasks/get`.
 */
export class GenericTasksWorkflow extends WorkflowEntrypoint<
	CloudflareEnv,
	GenericTasksWorkflowParams
> {
	async run(
		event: WorkflowEvent<GenericTasksWorkflowParams>,
		step: WorkflowStep,
	): Promise<void> {
		return withCoreStore(
			this.env,
			() => this.runInner(event, step),
			(promise) => this.ctx.waitUntil(promise),
		);
	}

	private async runInner(
		event: WorkflowEvent<GenericTasksWorkflowParams>,
		step: WorkflowStep,
	): Promise<void> {
		const { taskId, taskRowId, orgId } = event.payload;

		// Checkpoint only lifecycle fields. Dispatch re-reads its snapshots.
		const task = await step.do("load-task", () =>
			withCoreStore(this.env, () =>
				loadWorkflowTask(this.env, taskId, taskRowId, orgId),
			),
		);
		if (!task || isTerminalTaskStatus(task.status)) return;

		if (task.cancelRequestedAt) {
			await step.do("write-cancelled", () =>
				withCoreStore(this.env, () =>
					writeTerminalTask(this.env, task, { kind: "cancelled" }),
				),
			);
			await this.publishCurrentTaskState(taskId, task.orgId, task.appId);
			return;
		}

		// Checkpoint the dispatch outcome before any terminal write. A retry of
		// that write, including its cancellation re-check, must not dispatch again.
		const outcome = await step.do("dispatch", () =>
			withCoreStore(this.env, () => dispatchGenericTask(this.env, task)),
		);
		await step.do("write-terminal", () =>
			withCoreStore(this.env, () => writeTerminalTask(this.env, task, outcome)),
		);
		if (outcome.kind !== "noop") {
			await this.publishCurrentTaskState(taskId, task.orgId, task.appId);
		}
	}

	private async publishCurrentTaskState(
		taskId: string,
		orgId: string,
		appId: string,
	): Promise<void> {
		try {
			const state = await getGenericTaskState(this.env, taskId, orgId);
			await publishMcpTaskNotification({
				env: this.env,
				appId,
				organizationId: orgId,
				state,
			});
		} catch (error) {
			console.warn("[GenericTasksWorkflow] task notification publish failed", {
				taskId,
				message: error instanceof Error ? error.message : String(error),
			});
		}
	}
}
