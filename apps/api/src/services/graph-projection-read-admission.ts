import type { GraphProjectionInspection } from "./graph-projection-inspection";

const GRAPH_PROJECTION_CERTIFICATION_MAX_AGE_MS = 6 * 60 * 60 * 1000;

export function graphProjectionReadAdmission(input: {
	inspection: Pick<
		GraphProjectionInspection,
		"backlog" | "checkedAt" | "readiness" | "transportHealthy"
	>;
	maxCertificationAgeMs?: number;
	requiresGds?: boolean;
}): { allowed: boolean; reason: string | null } {
	const { inspection } = input;
	if (!inspection.transportHealthy) {
		return { allowed: false, reason: "neo4j_unreachable" };
	}
	if (inspection.readiness?.state !== "ready") {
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
	if (inspection.backlog.pendingCount > 0) {
		return { allowed: false, reason: "projection_backlog_pending" };
	}
	if (inspection.backlog.cursor < inspection.backlog.highWaterSequence) {
		return { allowed: false, reason: "projection_cursor_behind" };
	}
	if (inspection.readiness.persistedWatermark !== inspection.backlog.cursor) {
		return { allowed: false, reason: "projection_watermark_mismatch" };
	}
	if (!inspection.readiness.projectionEpoch) {
		return { allowed: false, reason: "projection_generation_missing" };
	}
	if (input.requiresGds) {
		if (
			inspection.readiness.gdsWatermark !==
			inspection.readiness.persistedWatermark
		) {
			return { allowed: false, reason: "gds_watermark_stale" };
		}
		if (
			inspection.readiness.gdsEpoch !== inspection.readiness.projectionEpoch
		) {
			return { allowed: false, reason: "gds_epoch_stale" };
		}
	}
	return { allowed: true, reason: null };
}
