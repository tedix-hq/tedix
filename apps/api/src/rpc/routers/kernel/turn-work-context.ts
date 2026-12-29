import { StewardCloseoutTargetsSchema } from "@tedix/api-contract/schemas/steward-closeout";
import type { KernelTurnInput } from "./kernel-types";
import type { KernelEnv } from "./llm";
import type {
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "./turn-work-contracts";

/** Explicit or run-stamped parent tedi of a nested delegation. */
function readParentTediId(...sources: Array<unknown>): string | null {
	for (const source of sources) {
		if (source && typeof source === "object") {
			const value = (source as { parentTediId?: unknown }).parentTediId;
			if (typeof value === "string" && value.trim()) return value.trim();
		}
	}
	return null;
}

/** Map persisted turn inputs and optional runtime hooks to the context the planner loads. */
export function buildKernelTurnContext(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
	turn: Pick<
		KernelTurnInput,
		| "delegationDepth"
		| "planRequest"
		| "onProgress"
		| "onExecutionAttempts"
		| "onRouteAttempts"
	>,
): KernelTurnInput {
	const { runRowMetadata, runtimeMetadata } = input;
	return {
		...(runtimeMetadata.stewardCloseoutTargets !== undefined
			? {
					stewardCloseoutTargets: StewardCloseoutTargetsSchema.parse(
						runtimeMetadata.stewardCloseoutTargets,
					),
				}
			: {}),
		...(runtimeMetadata.repositoryPublication === "git_push"
			? { repositoryPublication: "git_push" as const }
			: {}),
		holdDecisionWork: deps.holdAfterSettle,
		attachments: input.attachments,
		...(deps.previousHistoryCheckpoint
			? { previousHistoryCheckpoint: deps.previousHistoryCheckpoint }
			: {}),
		...(deps.onHistoryCheckpoint
			? { onHistoryCheckpoint: deps.onHistoryCheckpoint }
			: {}),
		...(deps.previousInventorySnapshot
			? { previousInventorySnapshot: deps.previousInventorySnapshot }
			: {}),
		...(deps.onInventorySnapshot
			? { onInventorySnapshot: deps.onInventorySnapshot }
			: {}),
		...(typeof runRowMetadata.promptTokenBudget === "number"
			? { promptTokenBudget: runRowMetadata.promptTokenBudget }
			: {}),
		...(typeof runRowMetadata.rankingBudgetMs === "number"
			? { rankingBudgetMs: runRowMetadata.rankingBudgetMs }
			: {}),
		...(deps.contextCache ? { contextCache: deps.contextCache } : {}),
		db: deps.db,
		env: deps.env,
		organizationId: input.organizationId,
		descopeUserId: input.descopeUserId,
		externalAgentPrincipalId: input.externalAgentPrincipalId,
		canReadWorkItems: input.canReadWorkItems,
		content: input.content,
		modelRef: input.modelRef,
		modelRefIsDefault: input.modelRefIsDefault,
		requireOwnModel: input.requireOwnModel,
		runId: input.runId,
		workItemId:
			typeof runtimeMetadata.workItemId === "string"
				? runtimeMetadata.workItemId
				: undefined,
		inferenceSource:
			typeof runtimeMetadata.source === "string"
				? `kernel:${runtimeMetadata.source}`
				: "kernel:route",
		// The bounded history read excludes this turn's already-persisted user message.
		conversationId: input.conversationId,
		currentUserMessageId: input.userMessageId,
		abortSignal: deps.plannerAbortSignal,
		readSteering: deps.readSteering,
		parentTediId: readParentTediId(runRowMetadata, runtimeMetadata),
		requesterTediId: deps.requesterTediId ?? null,
		...turn,
	};
}
