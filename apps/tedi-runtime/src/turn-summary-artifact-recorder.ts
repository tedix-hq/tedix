import type {
	TurnSummaryArtifactInput as CoreTurnSummaryArtifactInput,
	TurnSummaryArtifactBody,
} from "./artifacts-contract";
import type { HttpPlatformClient } from "./brain/platform-client";
import { logTediPersistenceFailure } from "./persistence-failure-log";
import { turnSummaryArtifactId } from "./turn-summary-artifact-id";

export interface TurnSummaryArtifactInput extends CoreTurnSummaryArtifactInput {
	platform: HttpPlatformClient;
	signal?: AbortSignal;
}

/**
 * Publish the Observer's turn summary as private JSON. The platform publishes
 * the content-addressed body and immutable claim together. Readers distinguish
 * these log artifacts by their `turn_summary` subkind.
 *
 * Returns the ID for the turn trace, or `null` on a recording failure.
 * Cancellation still propagates to the caller.
 */
export async function recordTurnSummaryArtifact(
	opts: TurnSummaryArtifactInput,
): Promise<string | null> {
	const {
		platform,
		tediId,
		conversationId,
		runId,
		turnId,
		observerSummary,
		userText,
		assistantText,
	} = opts;

	opts.signal?.throwIfAborted();
	const artifactId = turnSummaryArtifactId(runId);

	try {
		const body: TurnSummaryArtifactBody = {
			turn: {
				turnId,
				user: userText,
				assistant: assistantText,
			},
			observations: observerSummary.observations,
			currentTasks: observerSummary.currentTasks ?? [],
			suggestedResponse: observerSummary.suggestedResponse ?? null,
		};
		const json = JSON.stringify(body);
		opts.signal?.throwIfAborted();
		const sizeBytes = new TextEncoder().encode(json).byteLength;
		const input = {
			id: artifactId,
			tediId,
			conversationId,
			runId,
			kind: "log" as const,
			name: `turn_summary/${turnId}.json`,
			mimeType: "application/json",
			sizeBytes,
			content: json,
			accessClassification: "runtime_private" as const,
			metadata: {
				subKind: "turn_summary",
				producer: "isolate-do",
				turnId,
				observationCount: observerSummary.observations.length,
				hasCurrentTasks: (observerSummary.currentTasks?.length ?? 0) > 0,
				hasSuggestedResponse: Boolean(observerSummary.suggestedResponse),
			},
		};

		await platform.recordArtifact(input);
		opts.signal?.throwIfAborted();
		return artifactId;
	} catch (err) {
		opts.signal?.throwIfAborted();
		logTediPersistenceFailure("tedi.artifact.turn_summary_record_failed", err);
		return null;
	}
}
