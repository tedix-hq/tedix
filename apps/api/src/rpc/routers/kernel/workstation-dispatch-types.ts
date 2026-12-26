import type { BaseContext } from "../../orpc";

export type WorkstationDispatchTrigger =
	| "policy-auto-approval"
	| "agent-approval"
	| "human-approval";

export type WorkstationDispatchEnqueue = (input: {
	childRunId: string;
	content: string;
	delegateToTediId: string;
	metadata: Record<string, unknown>;
}) => Promise<{
	childRunId: string;
	childConversationId?: string;
	error?: string;
	status: "queued" | "failed";
}>;

export type WorkstationDispatchFailureRecorder = (input: {
	childConversationId?: string | null;
	childRunId: string;
	conversationId: string;
	delegatedTediId: string;
	error: string;
	existingMetadata?: Record<string, unknown> | null;
	organizationId: string;
	runId: string;
}) => Promise<void>;

export interface WorkstationDispatchDeps {
	db: BaseContext["db"];
	beforeEnqueue?: () => Promise<void>;
	enqueue: WorkstationDispatchEnqueue;
	recordDispatchFailure: WorkstationDispatchFailureRecorder;
	now?: () => string;
}

export interface WorkstationDispatchInput {
	/** Verbatim operator request (source content for the work-order block). */
	content: string;
	/** Home conversation the work card lives in. */
	conversationId: string;
	existingMetadata?: Record<string, unknown> | null;
	existingRuntimeMetadata?: Record<string, unknown> | null;
	organizationId: string;
	/** Home run id (= work-card id = approval request id). */
	runId: string;
	targetTediId: string;
	trigger: WorkstationDispatchTrigger;
	/** Home `message.received` id that carries the original request. */
	userMessageId: string;
	/** Work Item supervising this workstation child run, when one is available. */
	workItemId?: string | null;
	/** The persisted workstation work order (metadata.delegationWorkOrder). */
	workOrder: Record<string, unknown> | null;
}

export interface WorkstationDispatchResult {
	childConversationId?: string;
	childRunId: string;
	error?: string;
	status: "dispatched" | "failed";
}
