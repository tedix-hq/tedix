import type { Machine } from "@tedix/api-contract/schemas/machines";
import type { MachineToolCall } from "@tedix/api-contract/schemas/machine-tool-calls";
import type { MachineToolName } from "@tedix/api-contract/schemas/machine-tool-names";
import type { ListWorkApprovalInboxResultSchema } from "@tedix/api-contract/schemas/work-approvals";
import type {
	WorkAttemptOutcomeSchema,
	WorkAttemptSchema,
	WorkExecutorReference,
} from "@tedix/api-contract/schemas/work-attempts";
import type {
	WorkEvidencePreviewSchema,
	WorkEvidenceSchema,
} from "@tedix/api-contract/schemas/work-evidence";
import type {
	WorkItem,
	WorkItemAcceptanceContractSchema,
} from "@tedix/api-contract/schemas/work-item-record";
import type { NativeStewardCloseoutProof } from "@tedix/api-contract/schemas/steward-closeout";
import type {
	GetWorkItemResult,
	ListWorkItemAttemptsResult,
} from "@tedix/api-contract/schemas/work-item-detail";
import type {
	ListAgentRunsResult,
	TellPersonAboutAgentRunResult,
} from "@tedix/api-contract/schemas/work-agent-runs";
import type {
	ListWorkAttemptStepsResult,
	WorkAttemptMessage,
} from "@tedix/api-contract/schemas/work-attempt-steps";
import { TEDI_TASK_PURPOSE_CONTEXT } from "@tedix/api-contract/schemas/work-purpose-context";
import type { PlatformClientRequest } from "./platform-client";

export type WorkItemForContext = WorkItem;

export type StewardWorkInspection = GetWorkItemResult & {
	latestAttempt: WorkAttempt | null;
};
export type StewardWorkInput = {
	id: string;
	nativeStewardCloseout: NativeStewardCloseoutProof;
};

export type WorkAttemptOutcome = typeof WorkAttemptOutcomeSchema._output;
export type WorkItemAcceptanceContract =
	typeof WorkItemAcceptanceContractSchema._output;

export type WorkAttempt = typeof WorkAttemptSchema._output;
export type WorkEvidence = typeof WorkEvidenceSchema._output;

export type WorkApprovalInboxForContext =
	typeof ListWorkApprovalInboxResultSchema._output;

export interface WorkApprovalDecisionForContext {
	proposal: Record<string, unknown>;
	decision: Record<string, unknown>;
}

const WORK_AUTHORITY_READ_RETRY_COUNT = 3;
const workAuthorityReadRetryDelayMs = (attempt: number) =>
	Math.min(2_000, 250 * 2 ** (attempt - 1));

export interface PlatformClientWork {
	createWorkItem(params: {
		title: string;
		description?: string;
		workKind?: WorkItem["workKind"];
		riskLevel?: WorkItem["riskLevel"];
		priority?: WorkItem["priority"];
		objectiveId?: string;
		workClass?: "objective" | "maintenance" | "incident" | "hygiene";
		purposeExceptionExpiresAt?: string;
		projectId?: string;
		sourceSessionKey?: string;
		sourceIntentId?: string;
		dueDate?: string;
		deadline?: string;
		executorReference?: WorkExecutorReference;
		provenance?: Record<string, unknown>;
		metadata?: Record<string, unknown>;
	}): Promise<WorkItemForContext>;
	updateWorkItemSpecification(params: {
		workItemId: string;
		title?: string;
		description?: string | null;
		workKind?: WorkItem["workKind"];
		riskLevel?: WorkItem["riskLevel"];
		priority?: WorkItem["priority"];
	}): Promise<WorkItemForContext>;
	acceptWorkItem(params: {
		workItemId: string;
		acceptanceContract: WorkItemAcceptanceContract;
	}): Promise<WorkItemForContext>;
	/** Steps of the newest run on a Work Item, oldest first, and its messages. */
	listWorkAttemptSteps(params: {
		workItemId: string;
		afterSeq?: number;
		limit?: number;
	}): Promise<ListWorkAttemptStepsResult>;
	previewAgentRunScreenshot(params: {
		workItemId: string;
		evidenceId: string;
	}): Promise<typeof WorkEvidencePreviewSchema._output>;
	/** Follow-up for the run in progress; the server needs its owner or steward. */
	sendWorkAttemptMessage(params: {
		workItemId: string;
		body: string;
		/** Stop the agent's current turn and apply the follow-up right away. */
		interrupt?: boolean;
	}): Promise<WorkAttemptMessage>;
	stopWorkAttempt(params: { workItemId: string }): Promise<WorkAttemptMessage>;
	/** Update for the person in the chat a run was started from. */
	tellPersonAboutAgentRun(params: {
		workItemId: string;
		message: string;
	}): Promise<TellPersonAboutAgentRunResult>;
	/** The agent runs this tedi started, newest first, with their real state. */
	listAgentRuns(params?: {
		state?: "live" | "ended" | "all";
		limit?: number;
	}): Promise<ListAgentRunsResult>;
	/** The organization's machines that run agents. */
	listMachines(): Promise<{ machines: Machine[] }>;
	/** Queue one tool call for a named machine. */
	requestMachineToolCall(params: {
		machine: string;
		tool: MachineToolName;
		commandChat?: string;
		replyConversationId?: string;
		input: Record<string, string | number | boolean>;
	}): Promise<{
		callId: string;
		status: MachineToolCall["status"];
		approvalRequestId?: string;
	}>;
	readMachineToolCall(params: { callId: string }): Promise<MachineToolCall>;
	listWorkApprovalInbox(params?: {
		proposalId?: string;
		workItemId?: string;
		limit?: number;
		cursor?: { at: string; id: string };
	}): Promise<WorkApprovalInboxForContext>;
	decideWorkApproval(params: {
		proposalId: string;
		expectedProposalVersion: number;
		decision: "approved" | "rejected";
		rationale: string;
	}): Promise<WorkApprovalDecisionForContext>;
	startWorkAttempt(params: {
		workItemId: string;
		runId?: string;
		expiresAt?: string;
		metadata?: Record<string, unknown>;
	}): Promise<{ workItem: WorkItem; attempt: WorkAttempt; resumed: boolean }>;
	listWorkAttempts(params: {
		workItemId: string;
		cursor?: { at: string; id: string };
	}): Promise<{
		data: WorkAttempt[];
		nextCursor: { at: string; id: string } | null;
	}>;
	heartbeatWorkAttempt(params: {
		workItemId: string;
		attemptId: string;
	}): Promise<WorkAttempt>;
	settleWorkAttempt(params: {
		workItemId: string;
		attemptId: string;
		outcome: WorkAttemptOutcome;
		summary?: string;
		metadata?: Record<string, unknown>;
	}): Promise<{ workItem: WorkItem; attempt: WorkAttempt }>;
	submitWorkEvidence(params: {
		workItemId: string;
		attemptId: string;
		claimKey: string;
		kind: string;
		uri: string;
		digest?: string;
		mediaType?: string;
		label?: string;
		metadata?: Record<string, unknown>;
	}): Promise<WorkEvidence>;
	completeWorkItem(workItemId: string): Promise<WorkItemForContext>;
	inspectStewardWork(input: StewardWorkInput): Promise<StewardWorkInspection>;
	completeStewardWork(input: StewardWorkInput): Promise<WorkItemForContext>;
	closeoutDelegatedWorkItem(params: {
		id: string;
		sha: string;
		homeRunId: string;
		runId: string;
		linkedWorkItemId: string;
	}): Promise<WorkItemForContext>;
}

export const workMethods = {
	async createWorkItem(
		this: PlatformClientRequest,
		params: {
			title: string;
			description?: string;
			workKind?: WorkItem["workKind"];
			riskLevel?: WorkItem["riskLevel"];
			priority?: WorkItem["priority"];
			objectiveId?: string;
			workClass?: "objective" | "maintenance" | "incident" | "hygiene";
			purposeExceptionExpiresAt?: string;
			projectId?: string;
			sourceSessionKey?: string;
			sourceIntentId?: string;
			dueDate?: string;
			deadline?: string;
			executorReference?: WorkExecutorReference;
			provenance?: Record<string, unknown>;
			metadata?: Record<string, unknown>;
		},
	): Promise<WorkItemForContext> {
		// Purpose-context policy mirrors `workItemPurposeFor` in
		// `packages/db/src/queries/work-items/purpose.ts` (objective link wins;
		// otherwise class + DEFAULT_PURPOSE_EXCEPTION_TTL_MS = 7d expiry).
		// Kept inline: brain-bridge cannot depend on @tedix/db, and this RPC
		// payload also carries caller-supplied workClass/expiry overrides that
		// the server-side purpose resolver validates.
		const workClass =
			params.workClass ?? (params.objectiveId ? "objective" : "maintenance");
		return this.rpc("workItems", "create", {
			title: params.title,
			description: params.description,
			workKind: params.workKind ?? "other",
			riskLevel: params.riskLevel ?? "medium",
			priority: params.priority ?? "normal",
			accountableOwnerType: "tedi",
			accountableOwnerId: this.tediId,
			stewardType: "tedi",
			stewardId: this.tediId,
			objectiveId: params.objectiveId,
			workClass,
			purposeExceptionExpiresAt:
				workClass === "objective"
					? undefined
					: (params.purposeExceptionExpiresAt ??
						new Date(Date.now() + 7 * 24 * 60 * 60 * 1000).toISOString()),
			projectId: params.projectId,
			sourceSessionKey: params.sourceSessionKey,
			sourceIntentId: params.sourceIntentId,
			dueDate: params.dueDate,
			deadline: params.deadline,
			executorReference: params.executorReference,
			provenance: params.provenance,
			metadata: {
				...params.metadata,
				...(params.objectiveId
					? { purposeContext: "objective" }
					: { purposeContext: TEDI_TASK_PURPOSE_CONTEXT }),
			},
		});
	},

	async updateWorkItemSpecification(
		this: PlatformClientRequest,
		params: {
			workItemId: string;
			title?: string;
			description?: string | null;
			workKind?: WorkItem["workKind"];
			riskLevel?: WorkItem["riskLevel"];
			priority?: WorkItem["priority"];
		},
	): Promise<WorkItemForContext> {
		return this.rpc("workItems", "updateSpecification", {
			id: params.workItemId,
			title: params.title,
			description: params.description,
			workKind: params.workKind,
			riskLevel: params.riskLevel,
			priority: params.priority,
		});
	},

	async acceptWorkItem(
		this: PlatformClientRequest,
		params: {
			workItemId: string;
			acceptanceContract: WorkItemAcceptanceContract;
		},
	): Promise<WorkItemForContext> {
		return this.rpc("workItems", "accept", {
			id: params.workItemId,
			acceptanceContract: params.acceptanceContract,
		});
	},

	async listWorkAttemptSteps(
		this: PlatformClientRequest,
		params: {
			workItemId: string;
			afterSeq?: number;
			limit?: number;
		},
	): Promise<ListWorkAttemptStepsResult> {
		return this.rpc("workItems", "listAttemptSteps", {
			id: params.workItemId,
			afterSeq: params.afterSeq,
			limit: params.limit,
		});
	},

	async previewAgentRunScreenshot(
		this: PlatformClientRequest,
		params: { workItemId: string; evidenceId: string },
	): Promise<typeof WorkEvidencePreviewSchema._output> {
		return this.rpc("workItems", "previewEvidence", {
			id: params.workItemId,
			evidenceId: params.evidenceId,
			agentRunScreenshot: true,
		});
	},

	async sendWorkAttemptMessage(
		this: PlatformClientRequest,
		params: {
			workItemId: string;
			body: string;
			interrupt?: boolean;
		},
	): Promise<WorkAttemptMessage> {
		return this.rpc("workItems", "sendAttemptMessage", {
			id: params.workItemId,
			body: params.body,
			...(params.interrupt ? { interrupt: true } : {}),
		});
	},

	async stopWorkAttempt(
		this: PlatformClientRequest,
		params: {
			workItemId: string;
		},
	): Promise<WorkAttemptMessage> {
		return this.rpc("workItems", "stopAttempt", { id: params.workItemId });
	},

	async tellPersonAboutAgentRun(
		this: PlatformClientRequest,
		params: {
			workItemId: string;
			message: string;
		},
	): Promise<TellPersonAboutAgentRunResult> {
		return this.rpc("workItems", "tellPersonAboutAgentRun", {
			id: params.workItemId,
			message: params.message,
		});
	},

	async listAgentRuns(
		this: PlatformClientRequest,
		params: { state?: "live" | "ended" | "all"; limit?: number } = {},
	): Promise<ListAgentRunsResult> {
		return this.rpc("workItems", "listAgentRuns", params);
	},

	async listMachines(
		this: PlatformClientRequest,
	): Promise<{ machines: Machine[] }> {
		return this.rpc("machines", "list", {});
	},

	async requestMachineToolCall(
		this: PlatformClientRequest,
		params: {
			machine: string;
			tool: MachineToolName;
			commandChat?: string;
			replyConversationId?: string;
			input: Record<string, string | number | boolean>;
		},
	): Promise<{
		callId: string;
		status: MachineToolCall["status"];
		approvalRequestId?: string;
	}> {
		return this.rpc("machines", "requestToolCall", params);
	},

	async readMachineToolCall(
		this: PlatformClientRequest,
		params: {
			callId: string;
		},
	): Promise<MachineToolCall> {
		return this.rpc("machines", "readToolCall", params);
	},

	async listWorkApprovalInbox(
		this: PlatformClientRequest,
		params: {
			proposalId?: string;
			workItemId?: string;
			limit?: number;
			cursor?: { at: string; id: string };
		} = {},
	): Promise<WorkApprovalInboxForContext> {
		return this.rpc("workApprovals", "listInbox", params);
	},

	async decideWorkApproval(
		this: PlatformClientRequest,
		params: {
			proposalId: string;
			expectedProposalVersion: number;
			decision: "approved" | "rejected";
			rationale: string;
		},
	): Promise<WorkApprovalDecisionForContext> {
		return this.rpc("workApprovals", "decide", params);
	},

	async startWorkAttempt(
		this: PlatformClientRequest,
		params: {
			workItemId: string;
			runId?: string;
			expiresAt?: string;
			metadata?: Record<string, unknown>;
		},
	): Promise<{ workItem: WorkItem; attempt: WorkAttempt; resumed: boolean }> {
		return this.rpc("workItems", "startAttempt", {
			id: params.workItemId,
			runId: params.runId,
			expiresAt: params.expiresAt,
			metadata: params.metadata,
		});
	},

	async listWorkAttempts(
		this: PlatformClientRequest,
		params: {
			workItemId: string;
			cursor?: { at: string; id: string };
		},
	): Promise<{
		data: WorkAttempt[];
		nextCursor: { at: string; id: string } | null;
	}> {
		// Retry a transient read across brief database failover, never substitute
		// cached execution authority.
		return this.rpc(
			"workItems",
			"listAttempts",
			{ id: params.workItemId, cursor: params.cursor, limit: 100 },
			undefined,
			[503],
			{
				retry: WORK_AUTHORITY_READ_RETRY_COUNT,
				retryDelayMs: workAuthorityReadRetryDelayMs,
			},
		);
	},

	async heartbeatWorkAttempt(
		this: PlatformClientRequest,
		params: {
			workItemId: string;
			attemptId: string;
		},
	): Promise<WorkAttempt> {
		return this.rpc("workItems", "heartbeatAttempt", {
			id: params.workItemId,
			attemptId: params.attemptId,
		});
	},

	async settleWorkAttempt(
		this: PlatformClientRequest,
		params: {
			workItemId: string;
			attemptId: string;
			outcome: WorkAttemptOutcome;
			summary?: string;
			metadata?: Record<string, unknown>;
		},
	): Promise<{ workItem: WorkItem; attempt: WorkAttempt }> {
		return this.rpc("workItems", "settleAttempt", {
			id: params.workItemId,
			attemptId: params.attemptId,
			outcome: params.outcome,
			summary: params.summary,
			metadata: params.metadata,
		});
	},

	async submitWorkEvidence(
		this: PlatformClientRequest,
		params: {
			workItemId: string;
			attemptId: string;
			claimKey: string;
			kind: string;
			uri: string;
			digest?: string;
			mediaType?: string;
			label?: string;
			metadata?: Record<string, unknown>;
		},
	): Promise<WorkEvidence> {
		return this.rpc("workItems", "submitEvidence", {
			id: params.workItemId,
			attemptId: params.attemptId,
			claimKey: params.claimKey,
			kind: params.kind,
			uri: params.uri,
			digest: params.digest,
			mediaType: params.mediaType,
			label: params.label,
			metadata: params.metadata,
		});
	},

	async completeWorkItem(
		this: PlatformClientRequest,
		workItemId: string,
	): Promise<WorkItemForContext> {
		return this.rpc("workItems", "complete", { id: workItemId });
	},
	async inspectStewardWork(
		this: PlatformClientRequest,
		input: StewardWorkInput,
	): Promise<StewardWorkInspection> {
		const wire = {
			id: "native-steward-closeout" as const,
			nativeStewardCloseout: { ...input.nativeStewardCloseout, id: input.id },
		};
		const work = await this.rpc<GetWorkItemResult>(
			"workItems",
			"getById",
			wire,
			undefined,
			[503],
		);
		const attempts = await this.rpc<ListWorkItemAttemptsResult>(
			"workItems",
			"listAttempts",
			wire,
			undefined,
			[503],
		);
		return { ...work, latestAttempt: attempts.data[0] ?? null };
	},
	async completeStewardWork(
		this: PlatformClientRequest,
		input: StewardWorkInput,
	): Promise<WorkItemForContext> {
		// A lost response may follow a committed completion. Never retry this write.
		return this.rpc("workItems", "complete", {
			id: "native-steward-closeout",
			nativeStewardCloseout: { ...input.nativeStewardCloseout, id: input.id },
		});
	},
	async closeoutDelegatedWorkItem(
		this: PlatformClientRequest,
		params: {
			id: string;
			sha: string;
			homeRunId: string;
			runId: string;
			linkedWorkItemId: string;
		},
	): Promise<WorkItemForContext> {
		return this.rpc("workItems", "closeoutDelegated", params);
	},
};
