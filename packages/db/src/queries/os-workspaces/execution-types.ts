export interface OsGadgetExecutionScopeParams {
	organizationId: string;
	executionId: string;
}

export interface ClaimApprovedOsGadgetExecutionParams extends OsGadgetExecutionScopeParams {
	runId: string;
	billingReservationId: string | null;
	/** JSON string: the approval-time policy recheck that admitted dispatch. */
	policyDecision: string;
	/** JSON OsDerivedAccessEnvelope captured by the approval-time resource recheck. */
	resourceAccessEnvelope: string;
}

export interface RecordOsGadgetDispatchParams extends OsGadgetExecutionScopeParams {
	status: "queued" | "running" | "paused" | "completed" | "failed" | "canceled";
	runId: string;
	workflowInstanceId: string;
	executionEpoch: number;
}

export interface SettleAwaitingApprovalOsGadgetExecutionParams extends OsGadgetExecutionScopeParams {
	status: "denied" | "canceled";
	error: string;
	/** JSON string: the terminal approval/policy decision. */
	policyDecision: string;
}

export interface FailClaimedOsGadgetExecutionParams extends OsGadgetExecutionScopeParams {
	runId: string;
	error: string;
}
