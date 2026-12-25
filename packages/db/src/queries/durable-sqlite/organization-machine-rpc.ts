import type { StoredMachineToolName } from "@tedix/api-contract/schemas/machine-tool-names";
import type { MachineToolInput } from "@tedix/api-contract/schemas/machine-tool-inputs";
import type { MachineToolCallRequesterType } from "../../schema/machines";
import type { WorkstationLeaseRow } from "../../schema/workstations";

/** One queued call as the organization store keeps it, payload included. */
export type OrganizationMachineCall = {
	id: string;
	machineName: string;
	tool: StoredMachineToolName;
	/** The tool's checked input as JSON text. */
	input: string;
	requestedByType: MachineToolCallRequesterType;
	requestedById: string;
	status: "pending" | "claimed" | "done" | "failed" | "expired";
	result: string | null;
	error: string | null;
	claimedByReporterId: string | null;
	createdAt: string;
	claimedAt: string | null;
	finishedAt: string | null;
	expiresAt: string;
};

export type OrganizationMachineAnswer = {
	callId: string;
	ok: boolean;
	partial?: true;
	result?: string;
	error?: string;
};

/** What the shared change ledger needs about a result this round stored. */
export type OrganizationMachineStoredCall = {
	id: string;
	machineName: string;
	tool: StoredMachineToolName;
	requestedByType: MachineToolCallRequesterType;
	requestedById: string;
	status: "done" | "failed";
	result: string | null;
	error: string | null;
};

export type OrganizationMachineClaimInput = {
	orgId: string;
	machineName: string;
	reporterId: string;
	reporterAccount?: string;
	deviceId?: string;
	limit: number;
	results?: OrganizationMachineAnswer[];
	/**
	 * The connection lease epoch the caller holds. A round from an epoch that
	 * is no longer current claims and stores nothing.
	 */
	epoch?: number;
	at?: string;
};

export type OrganizationMachineClaimResult =
	| { fenced: true }
	| {
			fenced: false;
			calls: OrganizationMachineCall[];
			storedCalls: OrganizationMachineStoredCall[];
			/** Answers this reporter has stored, now or in an earlier round. */
			answeredCallIds: string[];
	  };

/** Workstation lease payload: the JSON a lease carries beyond its identity. */
export type OrganizationWorkstationLeasePayload = {
	leaseId: string;
	workItemId: string | null;
	attemptId: string | null;
	status: string;
	payload: string;
	updatedAt: string;
};

export type OrganizationMachineSnapshot = {
	orgId: string;
	calls: OrganizationMachineCall[];
	leasePayloads: OrganizationWorkstationLeasePayload[];
	leasePayloadRevisions?: WorkstationLeasePayloadRevision[];
	connectionLeases: {
		machineName: string;
		epoch: number;
		reporterId: string;
		openedAt: number;
	}[];
};

export type WorkstationLeaseRefs = Pick<
	WorkstationLeaseRow,
	"approvalIds" | "artifactRefs" | "adapters" | "capabilities" | "metadata"
>;
export type WorkstationLeasePayloadRevision = WorkstationLeaseRefs & {
	leaseId: string;
	revision: string;
};
export interface WorkstationLeasePayloadStore {
	saveWorkstationLeaseRefs(
		input: WorkstationLeaseRefs & { orgId: string; leaseId: string },
	): Promise<string | null>;
	readWorkstationLeaseRefs(input: {
		orgId: string;
		leaseId: string;
		revision: string;
	}): Promise<WorkstationLeaseRefs>;
}

export type OrganizationMachineRestoreResult = {
	calls: number;
	leasePayloads: number;
	connectionLeases: number;
	replayed: boolean;
};

export type MachineCommandRecovery = {
	orgId: string;
	id: string;
	firstExpiry: string;
	deadline: string;
	at: string;
};

export type { MachineToolInput };

/**
 * The organization's machine queue (payloads, answers), the machine
 * connection lease epoch and workstation lease payloads. A claim round names
 * the lease epoch it holds and is refused atomically when a newer connection
 * has taken the lease. Export and restore move the whole state between
 * stores; restore only fills gaps and never reopens a finished call.
 */
export type OrganizationMachineTediCall = {
	id: string;
	tediId: string;
	status: OrganizationMachineCall["status"];
	startedAt: string;
	finishedAt: string | null;
};

export interface OrganizationMachineRuntime extends WorkstationLeasePayloadStore {
	organizationMachineCallCreate(input: {
		orgId: string;
		call: Pick<
			OrganizationMachineCall,
			| "id"
			| "machineName"
			| "tool"
			| "input"
			| "requestedByType"
			| "requestedById"
		>;
		maxWaiting: number;
		at?: string;
	}): Promise<OrganizationMachineCall | null>;
	organizationMachineCallCoverage(input: {
		orgId: string;
		ids: string[];
	}): Promise<number>;
	organizationMachineCallRead(input: {
		orgId: string;
		id: string;
		at?: string;
	}): Promise<OrganizationMachineCall | null>;
	/** Calls made in `[from, until)`; the result text is never sent, only its length. */
	organizationMachineCallsList(input: {
		orgId: string;
		from: string;
		until: string;
		machineName?: string;
		writesOnly: boolean;
		order: "oldest" | "newest";
		after?: { createdAt: string; id: string };
		limit: number;
	}): Promise<
		(Omit<OrganizationMachineCall, "result" | "expiresAt"> & {
			resultChars: number | null;
		})[]
	>;
	/** Calls tedis queued in `[from, until]`, as the agent scorecard counts them. */
	organizationMachineTediCalls(input: {
		orgId: string;
		from: string;
		until: string;
	}): Promise<OrganizationMachineTediCall[]>;
	organizationMachineCommandStop(input: {
		orgId: string;
		id: string;
		at?: string;
		stopExpiredAt?: string;
	}): Promise<boolean>;
	organizationMachineCommandRecover(
		input: MachineCommandRecovery,
	): Promise<boolean>;
	organizationMachineClaim(
		input: OrganizationMachineClaimInput,
	): Promise<OrganizationMachineClaimResult>;
	/** Move the lease to `epoch`; false when a newer epoch already holds it. */
	organizationMachineLeaseAcquire(input: {
		orgId: string;
		machineName: string;
		epoch: number;
		reporterId: string;
		openedAt: number;
	}): Promise<{ current: boolean }>;
	organizationWorkstationLeaseSync(input: {
		orgId: string;
		leaseId: string;
	}): Promise<void>;
	organizationMachineStateExport(input: {
		orgId: string;
	}): Promise<OrganizationMachineSnapshot>;
	organizationMachineStateRestore(input: {
		orgId: string;
		/** Names one restore; sending it again changes nothing. */
		restoreId: string;
		authorizedBy: string;
		snapshot: OrganizationMachineSnapshot;
		at?: string;
	}): Promise<OrganizationMachineRestoreResult | { refused: string }>;
}
