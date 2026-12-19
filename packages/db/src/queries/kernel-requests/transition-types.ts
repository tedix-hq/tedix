import type { KernelRequestSnapshot } from "@tedix/api-contract/schemas/kernel-request";

export interface KernelRequestScope {
	organizationId: string;
	ownerUserId: string;
	id: string;
}

export interface TransitionKernelRequestParams extends KernelRequestScope {
	expectedVersion: number;
	eventId: string;
	snapshot: KernelRequestSnapshot;
	nextOwner: string;
	nextAction: string;
	nextDueAt: string | null;
	now: string;
}

export interface RearmKernelRequestParams extends KernelRequestScope {
	expectedVersion: number;
	/** The due time the caller observed; the re-arm applies only while it is unchanged. */
	expectedNextDueAt: string;
	nextDueAt: string;
	now: string;
}
