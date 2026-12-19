import type { coreQueryDb } from "@tedix/db/core-store/scope";
import type { TenantStoreDb } from "@tedix/db/queries/durable-sqlite/tenant-store";
import type { WorkspaceEnv, WorkspaceScope } from "./env";
import type { WorkspaceChangeHint } from "./event-ledger";
import type { checkGadgetExecutionReceiptPilot } from "./gadget-execution-archive";
import type { checkGadgetStatePilot } from "./gadget-state-pilot";
import type { WorkspaceRecoveryDrillPhase } from "./workspace-recovery-scope";

export const markerKey = "workspace-recovery-drill-marker";
export const afterRecoveryPointMarker = "After recovery point";
export const eventsReplayedMarker = "event replay verified";

export interface FixtureOutput {
	id: string;
	revisionId: string;
	bodyKey: string;
	expectedSha256: string;
}

/** A document or sheet body object copied byte for byte under the drill prefix. */
export interface BackedUpBody {
	key: string;
	sha256: string;
}

export interface EventWitness {
	head: number;
	count: number;
	historySha256: string;
}

export interface WorkspaceRecoveryReceipt {
	state: "prepared" | "restarting" | "verified";
	bookmark: string;
	capturedAt: string;
	outputs: FixtureOutput[];
	bodyKeys: string[];
	backup?: BackedUpBody[];
	ownerId: string;
	revokedId: string;
	executionId: string;
	executionSha256: string;
	gadgetId?: string;
	eventPilot?: { checkpoint: EventWitness; replay: EventWitness };
	receiptPilot?: Awaited<
		ReturnType<typeof checkGadgetExecutionReceiptPilot>
	> & {
		gadgetId: string;
	};
	statePilot?: Awaited<ReturnType<typeof checkGadgetStatePilot>> & {
		gadgetId: string;
	};
}

export interface WorkspaceRecoveryInput {
	ctx: DurableObjectState;
	db: TenantStoreDb;
	env: WorkspaceEnv;
	scope: WorkspaceScope;
	phase: WorkspaceRecoveryDrillPhase;
	agentId: string;
	copyExecution(
		executionId: string,
		output: string,
	): Promise<{ sha256: string }>;
	readExecution(executionId: string, sha256: string): Promise<string>;
	readChangeHints(scope: WorkspaceScope, after?: number): WorkspaceChangeHint[];
	replayChangeHints(expectedHead: number, hints: WorkspaceChangeHint[]): void;
	pilotExecutionReceipt(
		phase: "copy" | "verify",
		gadgetId: string,
		executionId: string,
	): ReturnType<typeof checkGadgetExecutionReceiptPilot>;
	pilotGadgetState(
		phase: "copy" | "verify",
		gadgetId: string,
	): ReturnType<typeof checkGadgetStatePilot>;
	restart: () => void;
}

export interface WorkspaceRecoveryContext {
	input: WorkspaceRecoveryInput;
	shared: ReturnType<typeof coreQueryDb>;
	bucket: WorkspaceEnv["R2_BUCKET"];
	backupKey(key: string): string;
}
