import type { DispatcherCall } from "./lane-dispatch-gateway";
import type { DispatchItem } from "./lane-dispatch-projection";
import type { Receipt } from "./lane-receipts";
import type { LaneResultProof } from "./lane-result-proof";
import type { ServeOptions } from "./lane-serve-options";
import type { RunnerDeps } from "./runner-deps";
import type { RunnerLog } from "./runner-log";

export interface SettlementHost {
	call: DispatcherCall;
	leases: {
		stopBridge(attemptId: string): void;
		bridgeProofRetry(receipt: Receipt): void;
		releaseExpired(receipt: Receipt): Promise<void>;
		renewRun(receipt: Receipt): Promise<unknown>;
		keepLease(receipt: Receipt): () => void;
		missingSession(receipt: Receipt): void;
	};
	settlements: Map<string, Promise<void>>;
	log: RunnerLog["log"];
	deps: RunnerDeps;
	directory: string;
	save(path: string, receipt: Receipt): void;
	recoverUndeclaredResult(receipt: Receipt): Promise<unknown>;
	proof: LaneResultProof;
	options: ServeOptions;
	ownerEnv: NodeJS.ProcessEnv;
	recordUnpushedCommits(receipt: Receipt): Promise<void>;
	offers: { reportProviderAllowances(): void };
	path(item: Pick<DispatchItem, "id" | "version">): string;
}
