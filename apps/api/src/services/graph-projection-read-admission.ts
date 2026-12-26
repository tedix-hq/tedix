import type { GraphProjectionReadState } from "@tedix/db/queries/graph-projection/readiness";
import { GRAPH_PROJECTION_UPDATES_WAITING_PATTERN } from "@tedix/db/schema/graph-projection";
import type { GraphProjectionInspection } from "./graph-projection-inspection";

const GRAPH_PROJECTION_CERTIFICATION_MAX_AGE_MS = 6 * 60 * 60 * 1000;

/**
 * How old GDS results (influence, communities, structural similarity) may be
 * for a read. They describe the shape of the whole graph, which one update
 * barely moves, and every read loads its facts from Postgres again. A day lets
 * one refresh a day keep these reads open.
 */
export const GRAPH_GDS_RESULTS_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const updatesWaitingReason = new RegExp(
	GRAPH_PROJECTION_UPDATES_WAITING_PATTERN,
);

/** Certified, or was and now only has graph updates waiting to be applied. */
export function graphProjectionReadyOrUpdating(
	readiness: Pick<GraphProjectionReadState, "state" | "reason"> | null,
): boolean {
	return (
		readiness?.state === "ready" ||
		(readiness?.state === "catching_up" &&
			updatesWaitingReason.test(readiness.reason ?? ""))
	);
}

/**
 * Decide whether the projection may be used. An ordinary read needs every
 * update applied. A GDS read (`requiresGds`) may be behind the graph up to
 * `GRAPH_GDS_RESULTS_MAX_AGE_MS`. A GDS refresh (`allowWaitingUpdates`) works
 * on what is applied so far. The certification age limits how long either may
 * go on while updates wait.
 */
export function graphProjectionReadAdmission(input: {
	inspection: Pick<
		GraphProjectionInspection,
		"backlog" | "checkedAt" | "readiness" | "transportHealthy"
	>;
	maxCertificationAgeMs?: number;
	allowWaitingUpdates?: boolean;
	requiresGds?: boolean;
	/** When the GDS results were computed; needed with `requiresGds`. */
	gdsRefreshedAt?: string | null;
}): { allowed: boolean; reason: string | null } {
	const { inspection } = input;
	const updatesMayWait = input.allowWaitingUpdates || input.requiresGds;
	if (!inspection.transportHealthy) {
		return { allowed: false, reason: "neo4j_unreachable" };
	}
	if (
		!inspection.readiness ||
		(updatesMayWait
			? !graphProjectionReadyOrUpdating(inspection.readiness)
			: inspection.readiness.state !== "ready")
	) {
		return {
			allowed: false,
			reason: inspection.readiness?.reason ?? "projection_not_certified",
		};
	}
	if (
		inspection.readiness.repairPhase !== "complete" ||
		inspection.readiness.repairHighWater === null ||
		inspection.backlog.cursor < inspection.readiness.repairHighWater
	) {
		return { allowed: false, reason: "baseline_repair_incomplete" };
	}
	if (inspection.backlog.poisonedCount > 0) {
		return { allowed: false, reason: "projection_poisoned" };
	}
	const certifiedAt = Date.parse(inspection.readiness.lastCertifiedAt ?? "");
	const checkedAt = Date.parse(inspection.checkedAt);
	const maxAge =
		input.maxCertificationAgeMs ?? GRAPH_PROJECTION_CERTIFICATION_MAX_AGE_MS;
	if (
		!Number.isFinite(certifiedAt) ||
		!Number.isFinite(checkedAt) ||
		checkedAt - certifiedAt > maxAge
	) {
		return { allowed: false, reason: "projection_certification_stale" };
	}
	if (!updatesMayWait && inspection.backlog.pendingCount > 0) {
		return { allowed: false, reason: "projection_backlog_pending" };
	}
	if (
		!updatesMayWait &&
		inspection.backlog.cursor < inspection.backlog.highWaterSequence
	) {
		return { allowed: false, reason: "projection_cursor_behind" };
	}
	// A drain moves the cursor before it records the watermark.
	if (
		!input.requiresGds &&
		inspection.readiness.persistedWatermark !== inspection.backlog.cursor
	) {
		return { allowed: false, reason: "projection_watermark_mismatch" };
	}
	if (!inspection.readiness.projectionEpoch) {
		return { allowed: false, reason: "projection_generation_missing" };
	}
	if (input.requiresGds) {
		if (
			inspection.readiness.gdsEpoch !== inspection.readiness.projectionEpoch
		) {
			return { allowed: false, reason: "gds_epoch_stale" };
		}
		const refreshedAt = Date.parse(input.gdsRefreshedAt ?? "");
		if (
			!Number.isFinite(refreshedAt) ||
			checkedAt - refreshedAt > GRAPH_GDS_RESULTS_MAX_AGE_MS
		) {
			return { allowed: false, reason: "gds_results_too_old" };
		}
	}
	return { allowed: true, reason: null };
}
