import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import type { FacetWorkflowTurnInput } from "./chat-turn-input";
import type { ComputerEnvironment } from "./computer-environment-types";
import type { ComputerExecutionWakeRecord } from "./computer-execution-wake";
import { computerSegmentNumber } from "./computer-workflow-continuation-checks";

export interface ComputerContinuationReadDeps {
	selected(): Promise<{
		environment?: ComputerEnvironment;
		ownerRunId?: string;
	}>;
	read(record: ComputerExecutionWakeRecord): Promise<Record<string, unknown>>;
	/** Runs after every execution identity is validated, before status transport. */
	observationStarted?(): Promise<void>;
}

/** Publish fenced observation starts separately from successful waiting receipts. */
export async function observeComputerWorkflowProgress(
	input: FacetWorkflowTurnInput & { executionIds: string[] },
	deps: {
		/** Invoke the callback only after admission and execution identity checks. */
		read(
			observationStarted: () => Promise<void>,
		): Promise<{ ready: boolean; retryAfterSeconds: number }>;
		publish(event: TediRuntimeEvent): Promise<void>;
		tediId: string;
		sequence(): number;
		now?: () => number;
	},
): Promise<{ ready: boolean; retryAfterSeconds: number }> {
	const publish = async (started: boolean) => {
		const sequence = deps.sequence();
		const observedAt = new Date(deps.now?.() ?? Date.now()).toISOString();
		const segment = computerSegmentNumber(input);
		await deps.publish({
			id: `${input.runId}:${started ? "computer-observe" : "computer-wait"}:${segment}:${sequence}`,
			tediId: deps.tediId,
			kind: started ? "message.progress" : "message.phase",
			conversationId: input.conversationId,
			runId: input.runId,
			sequence,
			payload: {
				phase: started ? "observing_computer" : "waiting_for_computer",
				source: "native_command_observation",
				observedAt,
				sessionKey: input.sessionKey,
				workItemId: input.workItemId,
				homeRunId: input.homeRunId,
				executionIds: input.executionIds,
				computerContinuation: segment,
			},
			runtime: { backend: "cloudflare-agents" },
			createdAt: observedAt,
		});
	};
	const result = await deps.read(() => publish(true));
	if (!result.ready) await publish(false);
	return result;
}
