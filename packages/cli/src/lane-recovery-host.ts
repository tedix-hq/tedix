import type { serialCalls } from "./lane-dispatch-calls";
import type { DispatcherCall } from "./lane-dispatch-gateway";
import type { DispatchItem } from "./lane-dispatch-projection";
import type { RunnerFailure } from "./lane-receipt-schema";
import type { Receipt, WorkAttempt } from "./lane-receipts";
import type { LaneResultProof } from "./lane-result-proof";
import type { ExecutorAvailability, LocalExecutor } from "./lane-routing";
import type { RunMaintenance } from "./lane-run-maintenance";
import type { ServeOptions } from "./lane-serve-options";
import type { RunnerDeps } from "./runner-deps";
import type { RunnerLog } from "./runner-log";
import type { ExecutorBudgets } from "./scheduler-budget";

export interface LaneRecoveryHost {
	log: RunnerLog["log"];
	readonly budgets: ExecutorBudgets;
	call: DispatcherCall;
	admission: {
		execute(
			item: DispatchItem,
			row: Receipt,
			attempt: WorkAttempt,
		): Promise<void>;
	};
	offers: {
		routeBackoff(
			item: Pick<DispatchItem, "id">,
			executor: LocalExecutor,
			model: string | undefined,
		): string | undefined;
	};
	running: Map<string, Promise<void>>;
	deps: Pick<RunnerDeps, "turnEndRetryMs" | "observe" | "machineAdmission">;
	leases: {
		stopBridge(attemptId: string): void;
		releaseExpired(receipt: Receipt, ownRun?: boolean): Promise<void>;
		renewRun(receipt: Receipt): Promise<unknown>;
	};
	save(path: string, row: Receipt): void;
	path(item: Pick<DispatchItem, "id" | "version">): string;
	maintenance: Pick<RunMaintenance, "has" | "scheduleCleanup">;
	recordTurnRefusal(
		executor: LocalExecutor,
		message: string,
		providerFailure?: string,
	): RunnerFailure["category"] | undefined;
	recordUnpushedCommits(row: Receipt): Promise<void>;
	settlement: {
		settle(receipt: Receipt): Promise<void>;
		complete(receipt: Receipt, recovered?: boolean): Promise<void>;
	};
	proof: Pick<LaneResultProof, "admissionHistory" | "checkResultFence">;
	readonly stopping: boolean;
	availability: Readonly<Record<LocalExecutor, ExecutorAvailability>>;
	preparing: ReadonlySet<string>;
	directory: string;
	refusedBridges: ReadonlySet<string>;
	settlementChecked: ReadonlySet<string>;
	queue: ReturnType<typeof serialCalls>;
	options: Pick<ServeOptions, "scope">;
}
