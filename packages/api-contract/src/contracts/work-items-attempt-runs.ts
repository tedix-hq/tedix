import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { oc } from "@orpc/contract";
import {
	ListAgentRunsInputSchema,
	ListAgentRunsResultSchema,
	TellPersonAboutAgentRunInputSchema,
	TellPersonAboutAgentRunResultSchema,
} from "../schemas/work-agent-runs";
import {
	AppendWorkAttemptStepsInputSchema,
	AppendWorkAttemptStepsResultSchema,
	CopySettledWorkAttemptStepsInputSchema,
	CopySettledWorkAttemptStepsResultSchema,
	ListWorkAttemptStepsInputSchema,
	ListWorkAttemptStepsResultSchema,
	SendWorkAttemptMessageInputSchema,
	StopWorkAttemptInputSchema,
	WorkAttemptMessageSchema,
} from "../schemas/work-attempt-steps";

export const workItemAttemptRunProcedures = {
	appendAttemptSteps: oc
		.route({
			mcp: { tool: "append_work_attempt_steps", kind: "write" },
			method: "POST",
			path: "/{id}/attempts/{attemptId}/steps",
			summary: "Report run steps",
			description:
				"Called by the runner holding the Attempt. Stores the new steps of its run and returns the follow-ups or stop waiting for it. A stale Attempt, or one held by another runner, is refused.",
		})
		.input(AppendWorkAttemptStepsInputSchema)
		.output(AppendWorkAttemptStepsResultSchema),

	listAttemptSteps: oc
		.route({
			mcp: {
				tool: "list_work_attempt_steps",
				kind: "read",
				nameScopes: { list_work_attempt_steps: "mcp:work" },
			},
			method: "GET",
			path: "/{id}/attempt-steps",
			summary: "List run steps",
			description:
				"Read the steps of a run on a Work Item, oldest first, with the messages sent to it. Without attemptId it reads the newest run.",
		})
		.input(ListWorkAttemptStepsInputSchema)
		.output(ListWorkAttemptStepsResultSchema),

	copySettledAttemptSteps: oc
		.route({
			method: "POST",
			path: "/{id}/attempts/{attemptId}/copy-settled-steps",
			summary: "Copy and verify one page of a settled Attempt's steps",
			// The storage migration pilot is run by a platform operator over direct RPC.
			mcp: { hidden: true },
		})
		.input(CopySettledWorkAttemptStepsInputSchema)
		.output(CopySettledWorkAttemptStepsResultSchema),

	sendAttemptMessage: oc
		.route({
			mcp: {
				tool: "send_work_attempt_message",
				kind: "write",
				nameScopes: { send_work_attempt_message: "mcp:work" },
			},
			method: "POST",
			path: "/{id}/attempt-messages",
			summary: "Send a follow-up to a run",
			description:
				"Send a follow-up to the run in progress on a Work Item. The agent applies it after its current turn ends; with interrupt set, the runner stops the current turn and applies it right away. An ended run can take an answer to its open question. Only the Work Item's owner or steward may send a message.",
		})
		.input(SendWorkAttemptMessageInputSchema)
		.output(WorkAttemptMessageSchema),

	stopAttempt: oc
		.route({
			mcp: {
				tool: "stop_work_attempt",
				kind: "write",
				nameScopes: { stop_work_attempt: "mcp:work" },
			},
			method: "POST",
			path: "/{id}/attempt-stop",
			summary: "Stop a run",
			description:
				"Ask the run in progress on a Work Item to stop. The runner ends the agent and settles the Attempt as cancelled. Needs a run in progress; only the Work Item's owner or steward may stop it.",
		})
		.input(StopWorkAttemptInputSchema)
		.output(WorkAttemptMessageSchema),

	listAgentRuns: oc
		.route({
			method: "GET",
			path: "/agent-runs",
			summary: "List agent runs started by tedis",
			description:
				"List the agent runs tedis started from a chat, newest first: whether each waits for a runner, runs or has ended, its newest step, the follow-ups not yet applied and, when it is not running, the reason the platform knows. A tedi reads only the runs it started.",
		})
		.route({
			mcp: {
				tool: "list_agent_runs",
				kind: "read",
				workNamespaceReadOnly: true,
				scope: "mcp:work.read",
			},
		})
		.input(ListAgentRunsInputSchema)
		.output(ListAgentRunsResultSchema),

	tellPersonAboutAgentRun: oc
		.route({
			method: "POST",
			path: "/{id}/agent-run-update",
			summary: "Tell the person about an agent run",
			description:
				"For the tedi that started an agent run from a chat: send the person an update about that run in the chat it was started from. Only that tedi may call it, and at most once per run in five minutes.",
		})
		.route({
			mcp: {
				tool: "tell_person_about_agent_run",
				kind: "write",
				scope: "mcp:work.write",
			},
		})
		.input(TellPersonAboutAgentRunInputSchema)
		.output(TellPersonAboutAgentRunResultSchema),
};
