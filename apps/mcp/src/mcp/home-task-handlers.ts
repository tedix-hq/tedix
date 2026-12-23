/**
 * MCP tasks extension (`io.modelcontextprotocol/tasks`) handlers backed by
 * the kernel runtime (docs/engineering/product/tedix-os.md).
 *
 * Why: `ask` turns can run 40–60s while many MCP callers time out at
 * ~15s. The protocol-shaped recovery is the tasks extension — `ask`
 * returns `task.id = homeRunId` (see `_emitTaskLinkage` in home-surface.ts +
 * handler.ts), and callers poll `tasks/get` until the run is terminal.
 *
 * Identity / scoping model mirrors the `home__*` surface tools exactly:
 *  - Handlers are built per request with the same org resolution the home
 *    tools use (`callerIdentity.organizationId ?? app.organizationId`) and
 *    only on the platform-operator surface (see wiring in `src/index.ts`).
 *  - Calls ride the apps/api service binding with `X-Service-Binding` +
 *    `X-Tedix-Org-Id` headers; `kernelRuntime.readRun` / `kernelRuntime.cancelRun`
 *    scope every query by that org server-side, so a task id from another org
 *    is indistinguishable from a missing one → `Task not found`.
 *  - A run waiting on approval is `input_required` with one `approval:<id>`
 *    form request. A person answers it with `tasks/update`, which records the
 *    decision through `kernelRuntime.respondApproval` (the same endpoint as
 *    `respond_home_approval`) under their forwarded credential. Agents keep
 *    the governed `respond_home_approval` tool.
 */

import {
	McpTaskError,
	type McpTaskHandlers,
	type McpTaskState,
} from "@tedix/mcp-shared/tasks";
import type { CallerIdentity } from "./caller-identity";
import {
	callKernelRuntime,
	checkHomeTaskResponse,
	extractRun,
	homeRunToTaskState,
} from "./home-task-runtime";
import {
	requireTaskApprovalAnswer,
	submitTaskApprovalAnswer,
} from "./task-approval-answer";

const HOME_APPROVAL_TOOL = "respond_home_approval";
const HOME_PLAN_APPROVAL_TOOL = "approve_home_plan";

export interface BuildHomeTaskHandlersInput {
	env: CloudflareEnv;
	/** Caller org — resolved exactly like the `home__*` tools (handler.ts):
	 * `callerIdentity.organizationId ?? app.organizationId`. */
	organizationId: string;
	/** Verified caller scopes delegated across the service-binding hop. */
	callerScopes?: readonly string[];
	/** Verified caller; only a person may answer an approval via tasks/update. */
	callerIdentity?: CallerIdentity;
	/** The person's bearer, forwarded when they answer an approval. */
	bearerToken?: string;
}

/**
 * Build org-scoped `tasks/get|update|cancel` handlers for `mountMcp()`.
 * Task id = homeRunId (the `run.id` returned by `ask`).
 */
export function buildHomeTaskHandlers(
	input: BuildHomeTaskHandlersInput,
): McpTaskHandlers {
	const { env, organizationId } = input;
	const callerScopes = input.callerScopes ?? [];

	async function readTaskState(taskId: string): Promise<McpTaskState> {
		const { data, status } = await callKernelRuntime(
			env,
			organizationId,
			callerScopes,
			"kernelRuntime/readRun",
			{ runId: taskId },
		);
		checkHomeTaskResponse(status, taskId);
		const run = extractRun(data);
		if (!run) {
			throw new McpTaskError(
				-32_603,
				"kernel runtime returned an unexpected readRun payload",
				{ taskId },
			);
		}
		return homeRunToTaskState(run);
	}

	return {
		get: ({ taskId }) => readTaskState(taskId),

		async update({ taskId, inputResponses }) {
			// Fresh read: the answer must name the approval pending right now.
			const state = await readTaskState(taskId);
			const { answer } = requireTaskApprovalAnswer(
				taskId,
				state,
				inputResponses,
			);
			await submitTaskApprovalAnswer(
				input,
				taskId,
				"kernelRuntime/respondApproval",
				{
					runId: taskId,
					decision: answer.decision,
					...(answer.note ? { note: answer.note } : {}),
				},
				{
					approveWith: HOME_APPROVAL_TOOL,
					rejectWith: HOME_APPROVAL_TOOL,
					planOnlyApproveWith: HOME_PLAN_APPROVAL_TOOL,
				},
			);
		},

		async cancel({ taskId }) {
			const { data, status } = await callKernelRuntime(
				env,
				organizationId,
				callerScopes,
				"kernelRuntime/cancelRun",
				{ runId: taskId, reason: "Canceled via MCP tasks/cancel" },
			);
			checkHomeTaskResponse(status, taskId);
			const run = extractRun(data);
			if (!run) {
				throw new McpTaskError(
					-32_603,
					"kernel runtime returned an unexpected cancelRun payload",
					{ taskId },
				);
			}
		},
	};
}
