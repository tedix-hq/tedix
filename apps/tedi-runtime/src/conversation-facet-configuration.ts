import type { AdaptiveRoutingContext } from "@tedix/api-contract/schemas/model-catalog";
import type { ModelGenerationSettings } from "@tedix/api-contract/schemas/model-generation";
import type { TurnExecutionRestriction } from "@tedix/api-contract/schemas/turn-execution-restriction";
import type { TurnImagePart } from "@tedix/voice/stt";
import type { SessionMessage } from "agents/sessions";
import type { DelegatedTurnBudget } from "./delegation-budget";
import { configureFacetGeneration } from "./facet-generation-settings";
import type { FacetToolDescriptor } from "./facet-tool-descriptors";
import type { AigMetadata } from "./llm";
import { resolveTurnExecutionRestriction } from "./turn-execution-restriction";
import type { WorkflowImageRef } from "./workflow-image-handoff";

export interface ConversationTurnConfiguration {
	/** This turn returns a reply through a caller with no chat approval stream. */
	stopForApproval?: boolean;
	executionRestriction?: TurnExecutionRestriction | null;
	delegationBudget?: DelegatedTurnBudget;
	turnMetadata?: Record<string, unknown> | null;
	system: string;
	stableSystemPrefix?: string | null;
	promptCacheSurface?: string | null;
	modelRef: string | null;
	observerModelRef?: string | null;
	observerDeployment?: string | null;
	adaptiveRouting?: AdaptiveRoutingContext | null;
	aigMetadata: AigMetadata;
	sessionKey: string;
	runId: string;
	maxSteps: number | null;
	maxOutputTokens?: number | null;
	reasoning?: ModelGenerationSettings["reasoningEffort"] | null;
	generation?: ModelGenerationSettings;
	toolDescriptors: FacetToolDescriptor[];
	/**
	 * Home delegated this turn for a signed-in person. Its message arrives as
	 * an instruction, and so does a follow-up they send while it runs.
	 */
	delegated?: boolean;
}

export interface ConfiguredConversationTurn {
	originalUiMessage?: SessionMessage;
	regenerationOf?: string;
	configuration: ConversationTurnConfiguration;
	text: string;
	images?: TurnImagePart[];
	imageRefs?: WorkflowImageRef[];
	freshHistory?: boolean;
	durableSubmissionId?: string;
}

export interface PendingFacetSubmission {
	originalUiMessage?: SessionMessage;
	configuration: ConversationTurnConfiguration;
	submissionId: string;
	deadlineExceeded?: true;
	priorTurnCount: number;
	turnInput: {
		text: string;
		imageRefs?: WorkflowImageRef[];
		images?: TurnImagePart[];
	};
}

export function conversationStableSystemPrefix({
	system,
	stableSystemPrefix,
}: ConversationTurnConfiguration): string | null {
	return stableSystemPrefix && system.startsWith(stableSystemPrefix)
		? stableSystemPrefix
		: null;
}

export function normalizeConversationFacetWireConfiguration(
	configuration: Record<string, unknown>,
): Record<string, unknown> {
	const input = configuration as unknown as ConversationTurnConfiguration;
	return {
		...configuration,
		stableSystemPrefix: conversationStableSystemPrefix(input),
		adaptiveRouting: input.adaptiveRouting ?? null,
		observerModelRef: input.observerModelRef ?? null,
		observerDeployment: input.observerDeployment ?? null,
		turnMetadata: input.turnMetadata ?? null,
		executionRestriction:
			resolveTurnExecutionRestriction(
				input.executionRestriction ?? undefined,
				input,
			) ?? null,
		generation: configureFacetGeneration({ runId: null }, input),
	};
}
