import { isLeanContextSession } from "@tedix/api-contract/utils/runtime-identity";
import {
	type AdaptiveLearningMode,
	adaptiveLearningModeForTurn,
} from "./adaptive-learning";
import type { BridgeTurnInput, RecentTurn } from "./bridge-turn-input";
import { isEphemeralSession } from "./ledger-turn-identity";
import type { ObserverToolExecutionEvidence } from "./observer-execution-evidence";

/** A run in which a person refused an approval card, or it expired. */
export const refusedApprovalKey = (runId: string) =>
	`refused-approval:${runId}`;

export interface TurnMemoryEffectsInput {
	user: RecentTurn;
	assistant: RecentTurn;
	runId: string;
	sessionKey: string;
	origin: string;
	/** Home Work Item served by this delegated turn, when present. */
	workItemId?: string;
	learningMode?: AdaptiveLearningMode;
	traceId?: string;
	/** Workflow commit captures these before the trace writer consumes the buffer. */
	toolCallRefs?: string[];
	/** Canonical, content-free tool outcomes captured before trace consumption. */
	executionEvidence?: ObserverToolExecutionEvidence[];
	/** See `BridgeTurnInput.staysInChat`. */
	staysInChat?: boolean;
	/** Await the bridge inline (workflow commit needs completion ordering). */
	awaitBridge?: boolean;
	/** Workflow commit logs only genuine inserts. */
	dailyLog?: boolean;
}

interface TurnMemoryEvidenceSource {
	toolCallRefsForRun(runId: string): string[];
	toolExecutionEvidenceForRun(runId: string): ObserverToolExecutionEvidence[];
}

type TurnMemoryEffectsPlan =
	| { skipReason: "lean_context_session" | "learning_disabled" }
	| {
			payload: BridgeTurnInput & { sessionKey: string };
			awaitBridge: boolean;
			dailyLog: boolean;
	  };

export function planTurnMemoryEffects(
	source: TurnMemoryEvidenceSource,
	input: TurnMemoryEffectsInput,
): TurnMemoryEffectsPlan {
	if (
		isLeanContextSession(input.sessionKey) ||
		isEphemeralSession(input.sessionKey)
	) {
		return { skipReason: "lean_context_session" };
	}
	const toolCallRefs =
		input.toolCallRefs ?? source.toolCallRefsForRun(input.runId);
	const executionEvidence =
		input.executionEvidence ?? source.toolExecutionEvidenceForRun(input.runId);
	// Preserve the shape and property order of the persisted bridge payload.
	const payload = {
		user: input.user,
		assistant: input.assistant,
		runId: input.runId,
		origin: input.origin,
		sessionKey: input.sessionKey,
		...(input.workItemId ? { workItemId: input.workItemId } : {}),
		...(toolCallRefs.length > 0 ? { toolCallRefs } : {}),
		...(executionEvidence.length > 0 ? { executionEvidence } : {}),
		...(input.learningMode !== undefined
			? { learningMode: input.learningMode }
			: {}),
		...(input.staysInChat ? { staysInChat: true } : {}),
		...(input.traceId ? { traceId: input.traceId } : {}),
	};
	if (
		(input.learningMode ??
			adaptiveLearningModeForTurn({
				userText: input.user.content,
				assistantText: input.assistant.content,
			})) === "disabled"
	) {
		return { skipReason: "learning_disabled" };
	}
	return {
		payload,
		awaitBridge: input.awaitBridge === true,
		// The daily log is one file for every chat.
		dailyLog:
			input.dailyLog !== false &&
			!input.sessionKey.startsWith("agent:main:chat-"),
	};
}
