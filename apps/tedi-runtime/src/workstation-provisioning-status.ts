import type { FiberRecoveryContext } from "agents";
import type { WorkstationEnv } from "./workstation";
import type {
	WorkstationIdentity,
	WorkstationRequestInput,
	WorkstationStatusInput,
} from "./workstation-inputs";

export const WORKSTATION_PROVISION_RECONCILE_INTERVAL_MS = 5_000;
export const WORKSTATION_PROVISION_RECONCILE_TIMEOUT_MS = 30 * 60_000;
/** Consecutive polls allowed before a clone has a retained Computer exec. */
export const WORKSTATION_REPO_SYNC_ADMISSION_POLLS = 3;
/**
 * Consecutive polls confirming a terminal install before settling. A
 * failed/timed_out/canceled install is deliberately never auto-retried (the
 * edge scopes self-bootstrap to `installStatus === "missing"`), so the lease
 * can never become ready without operator action — two confirming polls
 * guard against one transient probe misread, nothing more.
 */
export const WORKSTATION_INSTALL_TERMINAL_POLLS = 2;

export type WorkstationProvisionSettleReason =
	| {
			kind: "repo_sync_not_admitted";
			consecutiveMissingPolls: number;
			probe: "alive" | "unreachable";
			probeDetail?: string;
	  }
	| {
			kind: "install_terminal";
			installStatus: string;
			lastBootstrapError: string | null;
	  };

export type WorkstationProvisioningCheckpoint = WorkstationStatusInput & {
	attempt: number;
	startedAt: number;
	refreshId?: string;
	refreshReceipt?: Record<string, unknown>;
	/** Set when reconcile settled early instead of waiting out a stall. */
	settleReason?: WorkstationProvisionSettleReason;
};

/** Env + resolved tedi identity the DO wires into the reconcile loop. */
export interface WorkstationProvisioningDeps {
	env: WorkstationEnv;
	identity: WorkstationIdentity;
}

export function unknownRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null;
}

export function workstationProvisioningStatusInput(
	receipt: unknown,
	request: WorkstationRequestInput,
): WorkstationStatusInput | null {
	const record = unknownRecord(receipt);
	if (record?.accepted !== true || record.ok === false) return null;
	const lease = unknownRecord(record.workstationLease);
	const workstation = unknownRecord(record.workstation);
	const leaseId =
		typeof record.leaseId === "string"
			? record.leaseId
			: typeof lease?.id === "string"
				? lease.id
				: null;
	if (!leaseId) return null;
	const workstationId =
		typeof record.workstationId === "string"
			? record.workstationId
			: typeof workstation?.id === "string"
				? workstation.id
				: undefined;
	return {
		kernelRunId: request.kernelRunId,
		leaseId,
		traceBundleId: request.traceBundleId,
		workItemId: request.workItemId,
		workstationId,
	};
}

export function workstationProvisioningRecoveryInput(
	ctx: FiberRecoveryContext,
): WorkstationProvisioningCheckpoint | null {
	const snapshot = unknownRecord(ctx.snapshot);
	const leaseId = snapshot?.leaseId;
	if (typeof leaseId !== "string" || !leaseId) return null;
	return {
		refreshId:
			typeof snapshot.refreshId === "string" ? snapshot.refreshId : undefined,
		refreshReceipt: unknownRecord(snapshot.refreshReceipt) ?? undefined,
		attempt:
			typeof snapshot.attempt === "number" &&
			Number.isInteger(snapshot.attempt) &&
			snapshot.attempt >= 0
				? snapshot.attempt
				: 0,
		kernelRunId:
			typeof snapshot.kernelRunId === "string"
				? snapshot.kernelRunId
				: undefined,
		leaseId,
		startedAt:
			typeof snapshot.startedAt === "number" &&
			Number.isFinite(snapshot.startedAt)
				? snapshot.startedAt
				: ctx.createdAt,
		traceBundleId:
			typeof snapshot.traceBundleId === "string"
				? snapshot.traceBundleId
				: undefined,
		traceId:
			typeof snapshot.traceId === "string" ? snapshot.traceId : undefined,
		workItemId:
			typeof snapshot.workItemId === "string" ? snapshot.workItemId : undefined,
		workstationId:
			typeof snapshot.workstationId === "string"
				? snapshot.workstationId
				: undefined,
	};
}
