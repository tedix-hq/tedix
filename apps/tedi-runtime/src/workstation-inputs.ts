import type {
	WorkstationCapability,
	WorkstationProfileId,
} from "@tedix/api-contract/schemas/workstation-profile";
import type {
	WorkstationOperationLock,
	WorkstationSeatRole,
	WorkstationSessionKind,
} from "@tedix/api-contract/schemas/workstation";

export type WorkstationToolInput = {
	attemptId?: string;
	preparation?: "shell" | "repository";
	executionId?: string;
	kernelRunId?: string;
	reason?: string;
	setupPlan?: unknown[];
	workItemId?: string;
};

export type WorkstationSessionInput = {
	participantId?: string;
	sessionId?: string;
	sessionKind?: WorkstationSessionKind;
};

export type WorkstationLeaseSelectionInput = {
	leaseId?: string;
	workstationId?: string;
};

export type WorkstationExecInput = {
	command: string;
	cwd?: string;
	kernelRunId?: string;
	operationLock?: WorkstationOperationLock;
	profileId?: WorkstationProfileId;
	timeoutMs?: number;
	traceBundleId?: string;
	traceId?: string;
	workItemId?: string;
} & WorkstationLeaseSelectionInput &
	WorkstationSessionInput;

export type WorkstationProcessStartInput = {
	command: string;
	cwd?: string;
	kind?:
		| "dependency_install"
		| "typecheck"
		| "tests"
		| "lint"
		| "build"
		| "deploy"
		| "notebook"
		| "data"
		| "command";
	kernelRunId?: string;
	operationLock?: WorkstationOperationLock;
	processId?: string;
	profileId?: WorkstationProfileId;
	timeoutMs?: number;
	traceBundleId?: string;
	traceId?: string;
	workItemId?: string;
} & WorkstationLeaseSelectionInput &
	WorkstationSessionInput;

export type WorkstationProcessStatusInput = {
	kernelRunId?: string;
	leaseId?: string;
	participantId?: string;
	profileId?: WorkstationProfileId;
	processId: string;
	sessionId?: string;
	sessionKind?: WorkstationSessionKind;
	tailBytes?: number;
	traceBundleId?: string;
	traceId?: string;
	workItemId?: string;
	workstationId?: string;
};

export type WorkstationProcessWaitInput = WorkstationProcessStatusInput & {
	timeoutMs: number;
};

export type WorkstationProcessCancelInput = {
	kernelRunId?: string;
	leaseId?: string;
	participantId?: string;
	profileId?: WorkstationProfileId;
	processId: string;
	sessionId?: string;
	sessionKind?: WorkstationSessionKind;
	traceBundleId?: string;
	traceId?: string;
	workItemId?: string;
	workstationId?: string;
};

export type WorkstationIdentity = {
	orgId?: string | null;
	slug: string;
	tediId: string;
};

export type WorkstationRequestSeatInput = {
	permissionScopes?: string[];
	role?: WorkstationSeatRole;
	slug?: string;
	tediId: string;
};

export type WorkstationRequestInput = {
	attemptId?: string;
	preparation?: "shell" | "repository";
	environmentPolicy?: Record<string, unknown>;
	executionId?: string;
	kernelRunId?: string;
	objective?: string;
	persistencePolicy?: Record<string, unknown>;
	profileId?: WorkstationProfileId;
	reason?: string;
	requiredCapabilities?: WorkstationCapability[];
	seats?: WorkstationRequestSeatInput[];
	setupPlan?: unknown[];
	timeoutMs?: number;
	traceBundleId?: string;
	workItemId?: string;
};

export type WorkstationReleaseInput = {
	cwd?: string;
	preserveChanges?: boolean;
	leaseId: string;
	reason?: string;
	traceId?: string;
	workstationId?: string;
};

export type WorkstationStatusInput = {
	kernelRunId?: string;
	leaseId: string;
	/** What the caller needs ready; a shell runs without the checkout. */
	preparation?: "shell" | "repository";
	traceBundleId?: string;
	traceId?: string;
	workItemId?: string;
	workstationId?: string;
};
