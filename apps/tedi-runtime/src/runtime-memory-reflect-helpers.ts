import { buildTediConversationId } from "@tedix/api-contract/utils/runtime-identity";
import type { Observation } from "@tedix/context-core/types";
import { DEFAULT_SESSION_KEY } from "@tedix/tedi-session/session-harness";
import type { HttpPlatformClient } from "./brain/platform-client";
import type { RuntimeMemoryHost } from "./runtime-memory";

/**
 * Llama 3.3 sometimes wraps JSON in ```json … ``` fences. Strip them so the
 * downstream `parseObserverResult` (which calls JSON.parse directly) doesn't
 * fail on otherwise-valid payloads.
 */
export function stripCodeFences(text: string): string {
	const trimmed = text.trim();
	if (!trimmed.startsWith("```")) return trimmed;
	const withoutOpen = trimmed.replace(/^```(?:json)?\s*\n?/i, "");
	const withoutClose = withoutOpen.replace(/\n?```\s*$/, "");
	return withoutClose.trim();
}

/**
 * Serialize an observation set for Reflector token accounting + LLM input.
 *
 * The container plugin reaches into its tedix-context store layer for this; the
 * isolate has no such store, so we use a stable JSON form. The exact shape only
 * needs to be self-consistent — the Reflector compares before/after token
 * counts of the SAME serializer to decide whether condensation actually shrank
 * the set (the "reflection expanded → keep original" safety check).
 */
export function serializeObservationsForReflector(
	observations: Observation[],
): string {
	return JSON.stringify(observations);
}

export interface LearningTraceJob {
	runId: string;
	traceId?: string;
	sessionKey?: string;
	startedAt: string;
	endedAt: string;
	evidence: { userText: string; assistantText: string };
	rationaleRecordIds: string[];
	artifactIds: string[];
}

export async function projectLearningTrace(
	this: RuntimeMemoryHost,
	job: LearningTraceJob,
	platform: HttpPlatformClient,
	signal?: AbortSignal,
): Promise<void> {
	const { tediId, slug, orgId } = this.state;
	const evalResultId =
		(await this.scoreTurn({
			platform,
			tediId,
			orgId: orgId || undefined,
			runId: job.runId,
			assistantText: job.evidence.assistantText,
			outcome: "success",
		})) ?? undefined;
	signal?.throwIfAborted();
	if (job.rationaleRecordIds.length === 0 && job.artifactIds.length === 0)
		return;
	const conversationId = buildTediConversationId({
		tediRef: slug || tediId,
		sessionKey: job.sessionKey,
	});
	await this.emitTraceBundleForRun({
		platform,
		tediId,
		orgId: orgId || undefined,
		runId: job.runId,
		conversationId,
		sessionKey: job.sessionKey || DEFAULT_SESSION_KEY,
		startedAt: job.startedAt,
		endedAt: job.endedAt,
		emitConversationCreated: !(
			this.state.ledgerConversationsSeen ?? []
		).includes(conversationId),
		evidence: job.evidence,
		evalResultId,
		throwOnFailure: !signal,
	});
}
