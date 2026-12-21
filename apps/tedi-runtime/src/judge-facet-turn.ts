import type { EntryRecord } from "@earendil-works/pi-durable";
import type { ModelCatalogConfig } from "@tedix/api-contract/schemas/model-catalog-config";
import type { TediSessionModelIdentity } from "@tedix/tedi-session/session-harness";
import type { AigMetadata } from "./llm";

export interface JudgeFacetState {
	modelCatalog?: ModelCatalogConfig;
	system: string | null;
	sessionKey?: string | null;
	runId?: string | null;
	aigMetadata: AigMetadata | null;
	turnCount: number;
}

export interface JudgeFacetTurnResult {
	assistantText: string;
	modelIdentity: TediSessionModelIdentity;
	requestId: string | null;
	turnCount: number;
	turnMs: number;
}

export type JudgeParentPort = Pick<
	import("./do").AgentTediDO,
	"assertChatTurnActive" | "reservePiStep" | "recordPiStep"
>;

export function readJudgeAnswer(entry: EntryRecord | undefined) {
	const answer = entry?.model?.find((message) => message.role === "assistant");
	if (!answer || answer.role !== "assistant")
		throw new Error("Native judge answer is not an assistant");
	return answer;
}

export function formatJudgeTurnResult(
	answer: ReturnType<typeof readJudgeAnswer>,
	modelIdentity: TediSessionModelIdentity,
	turnCount: number,
	startedAt: number,
): JudgeFacetTurnResult {
	const assistantText = answer.content
		.map((part) => (part.type === "text" ? part.text : ""))
		.join("")
		.trim();
	return {
		assistantText,
		modelIdentity,
		requestId: answer.responseId ?? null,
		turnCount,
		turnMs: Date.now() - startedAt,
	};
}
