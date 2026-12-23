import type { EntryRecord } from "@earendil-works/pi-durable";
import type { ModelCatalogConfig } from "@tedix/api-contract/schemas/model-catalog-config";
import type { ModelGenerationSettings } from "@tedix/api-contract/schemas/model-generation";
import type { TediSessionModelIdentity } from "@tedix/tedi-session/session-harness";
import type { EvaluationAdmission } from "./evaluation-prompts";
import type { AigMetadata } from "./llm";
import type { FacetTurnUsage } from "./step-telemetry";

export interface SynthesisFacetState {
	generation?: ModelGenerationSettings;
	evaluation?: EvaluationAdmission;
	modelCatalog?: ModelCatalogConfig;
	system: string | null;
	sessionKey?: string | null;
	modelRef: string | null;
	runId?: string | null;
	aigMetadata: AigMetadata | null;
	turnCount: number;
}

export interface SynthesisFacetTurnResult {
	assistantText: string;
	modelIdentity: TediSessionModelIdentity;
	requestId: string | null;
	turnCount: number;
	turnMs: number;
	usage?: FacetTurnUsage;
}

export type SynthesisParentPort = Pick<
	import("./do").AgentTediDO,
	| "assertChatTurnActive"
	| "reservePiStep"
	| "recordPiStep"
	| "recordEvaluationContext"
	| "recordEvaluationModelReceipt"
>;

export function readSynthesisAnswer(entry: EntryRecord | undefined) {
	const answer = entry?.model?.find((message) => message.role === "assistant");
	if (!answer || answer.role !== "assistant")
		throw new Error("Native synthesis answer is not an assistant");
	return answer;
}

export function formatSynthesisTurnResult(
	answer: ReturnType<typeof readSynthesisAnswer>,
	modelIdentity: TediSessionModelIdentity,
	turnCount: number,
	startedAt: number,
	measuredUsage: FacetTurnUsage,
): SynthesisFacetTurnResult {
	const assistantText = answer.content
		.map((part) => (part.type === "text" ? part.text : ""))
		.join("")
		.trim();
	return {
		...(measuredUsage.totalTokens !== null ? { usage: measuredUsage } : {}),
		assistantText,
		modelIdentity,
		requestId: answer.responseId ?? null,
		turnCount,
		turnMs: Date.now() - startedAt,
	};
}
