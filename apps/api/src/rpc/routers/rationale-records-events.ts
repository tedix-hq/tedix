/**
 * Cognitive-event bridge for rationale records: surfaces decisions and their
 * outcomes on the runtime spine (`tedi_runtime_events`) so Tedix OS Activity
 * can replay "what was decided" alongside "what was done". Best-effort: a
 * bridge failure must never break the rationale write.
 */

import { EVERYONE_READER } from "@tedix/db/queries/rationale-records/readable-by";
import { listReadableRationaleIds } from "@tedix/db/queries/rationale-records/reads";
import { extractFactIdsFromEvidence } from "@tedix/api-contract/utils/fact-evidence";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import type { BaseContext } from "../orpc";
import { insertRuntimeEvent } from "./cognitive-runtime/events-policy";
import { resolveTediRuntimeBackend } from "./cognitive-runtime/runtime-event-normalize";

export function emitDecisionRecordedRuntimeEvent(
	context: BaseContext,
	recorded: {
		organizationId: string;
		tediId: string;
		rationaleRecordId: string;
		action: string;
		category: string;
		confidence: number;
		objectiveId: string | undefined;
		approvalRequestId: string | undefined;
		evidence: unknown;
		createdAt: string;
	},
	episodeTrace: string | null | undefined,
): void {
	context.waitUntil?.(
		Promise.all([
			resolveTediRuntimeBackend(context, recorded.tediId),
			// The event is read by everyone who can open the tedi.
			listReadableRationaleIds(
				context.db,
				recorded.organizationId,
				[recorded.rationaleRecordId],
				EVERYONE_READER,
			),
		])
			.then(([runtimeBackend, readable]) =>
				insertRuntimeEvent(context, {
					organizationId: recorded.organizationId,
					tediId: recorded.tediId,
					kind: "decision.recorded",
					runtimeBackend,
					approvalRequestId: recorded.approvalRequestId,
					...(episodeTrace
						? { runtimeMetadata: { traceId: episodeTrace } }
						: {}),
					payload: {
						rationaleRecordId: recorded.rationaleRecordId,
						...(readable.size ? { action: recorded.action } : {}),
						category: recorded.category,
						confidence: recorded.confidence,
						objectiveId: recorded.objectiveId ?? null,
						// Cited/ignored join: facts this decision USED as evidence.
						// Cross with the episode's memory.retrieved.factIds (returned) →
						// cited = ∩, ignored = returned − cited. Enables "which retrieved
						// facts actually shaped the decision" in Tedix OS Activity replay.
						citedFactIds: extractFactIdsFromEvidence(recorded.evidence),
					},
					createdAt: recorded.createdAt,
				}),
			)
			.catch((err) =>
				console.warn("[CognitiveBridge] decision.recorded emit failed", {
					exception: safeExceptionTopology(err),
				}),
			),
	);
}

/**
 * The OUTCOME of a decision (not just its recording). Pairs with
 * decision.recorded so a replay shows decision → resolution. Tedi-scoped.
 */
export function emitDecisionCompletedRuntimeEvent(
	context: BaseContext,
	completed: {
		id: string;
		orgId: string;
		tediId: string | null;
		outcomeStatus: string | null;
		category: string;
		confidence: number;
		completedAt: string | null;
	},
	episodeTrace: string | null | undefined,
): void {
	const tediId = completed.tediId;
	if (!tediId) return;

	context.waitUntil?.(
		resolveTediRuntimeBackend(context, tediId)
			.then((runtimeBackend) =>
				insertRuntimeEvent(context, {
					organizationId: completed.orgId,
					tediId,
					kind: "decision.completed",
					runtimeBackend,
					...(episodeTrace
						? { runtimeMetadata: { traceId: episodeTrace } }
						: {}),
					payload: {
						rationaleRecordId: completed.id,
						outcomeStatus: completed.outcomeStatus,
						category: completed.category,
						confidence: completed.confidence,
					},
					createdAt: completed.completedAt ?? new Date().toISOString(),
				}),
			)
			.catch((err) =>
				console.warn("[CognitiveBridge] decision.completed emit failed", {
					exception: safeExceptionTopology(err),
				}),
			),
	);
}
