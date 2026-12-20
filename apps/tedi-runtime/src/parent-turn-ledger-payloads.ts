import type { TediRuntimeEvent } from "@tedix/api-contract/schemas/cognitive-runtime";
import type { RecentTurn } from "./bridge-turn-input";
import type { TurnBlob } from "./ledger-turn-payloads";
import {
	bodyExecutionUsageFromSteps,
	type FacetTurnUsage,
	type StepTelemetryPayload,
} from "./step-telemetry";

export function buildStepCompletedEvent({
	tediId,
	conversationId,
	runId,
	sequence,
	payload,
	createdAt,
}: {
	tediId: string;
	conversationId: string;
	runId: string;
	sequence: number;
	payload: StepTelemetryPayload;
	createdAt: string;
}): TediRuntimeEvent {
	return {
		id: `${runId}:step:${payload.stepNumber}:${sequence}`,
		tediId,
		kind: "step.completed",
		conversationId,
		runId,
		sequence,
		payload,
		runtime: { backend: "cloudflare-agents" },
		createdAt,
	};
}

export function completedTurnUsage(
	stepTotalTokens: number | null,
	usageSteps: Parameters<typeof bodyExecutionUsageFromSteps>[0],
	facetUsage: FacetTurnUsage | undefined,
) {
	// Structured usage comes from the observed steps. For the scalar total,
	// prefer the facet's own count, preserving null when neither source has data.
	const usage =
		stepTotalTokens != null
			? bodyExecutionUsageFromSteps(usageSteps)
			: undefined;
	const tokensUsed = facetUsage?.totalTokens ?? stepTotalTokens;
	return { tokensUsed, usage };
}

export function ledgerUserTurn(turn: RecentTurn): TurnBlob {
	return {
		content: turn.content,
		...(turn.attachments?.length ? { attachments: turn.attachments } : {}),
		ts: turn.ts,
	};
}

export function ledgerAssistantTurn(turn: RecentTurn): TurnBlob {
	return { content: turn.content, ts: turn.ts };
}
