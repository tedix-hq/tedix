import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import type { ComputerExecutionWakeRecord } from "./computer-execution-wake";

type NativeExecutionOwner = {
	workItemId: string;
	runId: string;
	leaseId: string;
};

function isPendingNativeExecution(
	record: ComputerExecutionWakeRecord,
	input: NativeExecutionOwner,
): boolean {
	return (
		record.workItemId === input.workItemId &&
		record.launchedByRunId === input.runId &&
		record.environment.leaseId === input.leaseId &&
		!record.collectedByRunId &&
		!record.terminalReceipt
	);
}

/** Cleanup cannot destroy an unresolved command owned by this exact run/lease.
 * A polling deadline is not terminal evidence or permission to destroy its body. */
export async function hasPendingNativeComputerExecution(
	storage: Pick<DurableObjectStorage, "list">,
	input: NativeExecutionOwner,
): Promise<boolean> {
	const records = await storage.list<ComputerExecutionWakeRecord>({
		prefix: "computer-exec-wake:",
	});
	return [...records.values()].some((record) =>
		isPendingNativeExecution(record, input),
	);
}

/** A whole-run cancellation overrides retention, but only for its exact jobs. */
export async function retainComputerForNativeExecutions(
	storage: Pick<DurableObjectStorage, "list" | "put">,
	input: NativeExecutionOwner,
	deps: {
		canceled: boolean;
		cancel(
			record: ComputerExecutionWakeRecord,
		): Promise<Record<string, unknown>>;
	},
): Promise<boolean> {
	if (!deps.canceled) return hasPendingNativeComputerExecution(storage, input);
	const records = await storage.list<ComputerExecutionWakeRecord>({
		prefix: "computer-exec-wake:",
	});
	for (const [key, record] of records) {
		if (!isPendingNativeExecution(record, input)) continue;
		try {
			const receipt = await deps.cancel(record);
			if (receipt.terminal === true)
				await storage.put(key, { ...record, terminalReceipt: receipt });
		} catch (error) {
			// Cancellation must still reach the existing bounded lease release path.
			// An unavailable cancel response is never fabricated as terminal evidence.
			console.error({
				component: "tedi-runtime-computer",
				event: "tedi.computer.native_cancellation_failed",
				exception: exceptionTopology(error),
			});
		}
	}
	return false;
}
