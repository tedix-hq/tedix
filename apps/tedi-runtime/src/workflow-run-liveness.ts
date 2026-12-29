import type { PlatformClient } from "./brain/platform-client";
import type { FacetWorkflowTurnInput } from "./chat-turn-input";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { isEphemeralSessionKey } from "@tedix/api-contract/utils/runtime-identity";
import { withTimeout } from "./with-timeout";

export const WORKFLOW_TURN_HEARTBEAT_MS = 60_000;
const HEARTBEAT_DRAIN_TIMEOUT_MS = 1_000;

/** Clock skew allowance below the run's arrival time; partitions span days. */
const TERMINAL_READ_SKEW_MS = 24 * 60 * 60_000;

/** What a redelivered turn returns when its run already ended. */
export const RUN_TERMINAL_RESULT = {
	text: "",
	stopReason: "run_terminal",
	toolCalls: [],
};

/**
 * Filter at the API so a terminal cannot hide behind days of retry rows.
 * `userTs` bounds the read, so sealed log partitions older than the run are
 * not queried on every turn.
 */
export async function workflowRunIsTerminal(
	platform: Pick<PlatformClient, "listRuntimeEvents"> | null,
	runId: string,
	userTs?: number,
): Promise<boolean> {
	if (!platform) throw new Error("Workflow runtime ledger unavailable");
	const since =
		typeof userTs === "number" && Number.isFinite(userTs) && userTs > 0
			? new Date(userTs - TERMINAL_READ_SKEW_MS).toISOString()
			: undefined;
	const pages = await Promise.all(
		(["run.completed", "run.failed", "run.canceled"] as const).map((kind) =>
			platform.listRuntimeEvents({
				runId,
				kind,
				limit: 1,
				...(since ? { since } : {}),
			}),
		),
	);
	return pages.some(({ events }) => events.length > 0);
}

/** An isolate timer proves only this invocation is alive; eviction stops it. */
export async function withWorkflowTurnLiveness<T>(
	input: FacetWorkflowTurnInput,
	platform: Pick<PlatformClient, "recordRuntimeEvent">,
	tediId: string,
	run: () => Promise<T>,
): Promise<T> {
	if (isEphemeralSessionKey(input.sessionKey)) return run();
	let stopped = false;
	let pending: Promise<void> | undefined;
	let timer: ReturnType<typeof setTimeout>;
	const arm = () => {
		timer = setTimeout(() => {
			pending = platform
				.recordRuntimeEvent({
					id: crypto.randomUUID(),
					tediId,
					runId: input.runId,
					conversationId: input.conversationId,
					kind: "message.progress",
					payload: { operation: "workflow_turn_heartbeat" },
					runtime: { backend: "cloudflare-agents" },
					createdAt: new Date().toISOString(),
				})
				.then(
					() => {},
					(error: unknown) => {
						console.warn("[workflow] turn heartbeat failed", {
							exception: exceptionTopology(error),
						});
					},
				)
				.finally(() => {
					pending = undefined;
					if (!stopped) arm();
				});
		}, WORKFLOW_TURN_HEARTBEAT_MS);
	};
	arm();
	try {
		return await run();
	} finally {
		stopped = true;
		clearTimeout(timer!);
		if (pending) {
			await withTimeout(
				pending,
				HEARTBEAT_DRAIN_TIMEOUT_MS,
				"Workflow turn heartbeat",
			).catch(() => {
				// A heartbeat timeout must not replace the turn's outcome.
			});
		}
	}
}
