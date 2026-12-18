import type {
	ActivityReviewGroup,
	TraceEvidenceCoverage,
	TraceFreshnessCoverage,
} from "@tedix/api-contract/schemas/tedi-observability-schemas";
import { latestIso, timestampMs } from "./trace-evidence-timestamps";

const ACTIVITY_REVIEW_TRACE_PROOF_TARGET = 0.8;

const ACTIVITY_REVIEW_TRACE_FRESHNESS_TARGET = 0.9;

export const ACTIVITY_REVIEW_TRACE_FRESHNESS_MAX_LAG_MS = 5 * 60 * 1000;

export function buildTraceEvidenceCoverage(
	groups: Pick<ActivityReviewGroup, "traceEvidence">[],
): TraceEvidenceCoverage {
	const totalGroups = groups.length;
	const auditOnlyGroups = groups.filter(
		(group) => group.traceEvidence.status === "audit_only",
	).length;
	const runtimeLinkedGroups = groups.filter(
		(group) => group.traceEvidence.status === "runtime_linked",
	).length;
	const mcpLinkedGroups = groups.filter(
		(group) => group.traceEvidence.status === "mcp_linked",
	).length;
	const cognitiveLinkedGroups = groups.filter(
		(group) => group.traceEvidence.status === "cognitive_linked",
	).length;
	const retrievalDecisionLinkedGroups = groups.filter(
		(group) => group.traceEvidence.status === "retrieval_decision_linked",
	).length;
	const missingTraceGroups = groups.filter(
		(group) => group.traceEvidence.status === "missing_trace",
	).length;
	const proofLinkedGroups =
		mcpLinkedGroups +
		runtimeLinkedGroups +
		cognitiveLinkedGroups +
		retrievalDecisionLinkedGroups;
	const proofCoverageRate =
		totalGroups > 0 ? proofLinkedGroups / totalGroups : 0;
	const warnings = Array.from(
		new Set(groups.flatMap((group) => group.traceEvidence.warnings)),
	);
	const status: TraceEvidenceCoverage["status"] =
		totalGroups === 0
			? "no_data"
			: proofCoverageRate >= ACTIVITY_REVIEW_TRACE_PROOF_TARGET
				? "met"
				: proofCoverageRate >= ACTIVITY_REVIEW_TRACE_PROOF_TARGET / 2
					? "warning"
					: "breach";

	return {
		status,
		targetCoverageRate: ACTIVITY_REVIEW_TRACE_PROOF_TARGET,
		proofCoverageRate,
		proofLinkedGroups,
		auditOnlyGroups,
		mcpLinkedGroups,
		runtimeLinkedGroups,
		cognitiveLinkedGroups,
		retrievalDecisionLinkedGroups,
		missingTraceGroups,
		warnings,
	};
}

function latestProofTimestamp(
	group: Pick<ActivityReviewGroup, "endedAt" | "traceEvidence">,
): string | null {
	switch (group.traceEvidence.status) {
		case "mcp_linked":
			return group.endedAt;
		case "runtime_linked":
			return group.traceEvidence.latestRuntimeAt;
		case "cognitive_linked":
			return (
				group.traceEvidence.latestCognitiveAt ??
				group.traceEvidence.latestRuntimeAt
			);
		case "retrieval_decision_linked":
			return (
				group.traceEvidence.latestDecisionAt ??
				group.traceEvidence.latestRetrievalAt ??
				group.traceEvidence.latestCognitiveAt ??
				group.traceEvidence.latestRuntimeAt
			);
		case "audit_only":
		case "missing_trace":
			return null;
	}
}

export function buildTraceFreshnessCoverage(
	groups: Pick<ActivityReviewGroup, "endedAt" | "traceEvidence">[],
): TraceFreshnessCoverage {
	const proofGroups = groups.filter(
		(group) =>
			group.traceEvidence.status !== "audit_only" &&
			group.traceEvidence.status !== "missing_trace",
	);
	let freshGroups = 0;
	let staleGroups = 0;
	let missingProofTimestampGroups = 0;
	let maxLagMs: number | null = null;
	let latestAuditAt: string | null = null;
	let latestProofAt: string | null = null;

	for (const group of proofGroups) {
		latestAuditAt = latestIso(latestAuditAt, group.endedAt);
		const proofAt = latestProofTimestamp(group);
		latestProofAt = latestIso(latestProofAt, proofAt);
		const auditMs = timestampMs(group.endedAt);
		const proofMs = timestampMs(proofAt);
		if (auditMs == null || proofMs == null) {
			missingProofTimestampGroups += 1;
			continue;
		}
		const lagMs = Math.abs(auditMs - proofMs);
		maxLagMs = maxLagMs == null ? lagMs : Math.max(maxLagMs, lagMs);
		if (lagMs <= ACTIVITY_REVIEW_TRACE_FRESHNESS_MAX_LAG_MS) {
			freshGroups += 1;
		} else {
			staleGroups += 1;
		}
	}

	const freshnessRate =
		proofGroups.length > 0 ? freshGroups / proofGroups.length : 0;
	const warnings = [
		...(staleGroups > 0 ? ["trace_proof_stale"] : []),
		...(missingProofTimestampGroups > 0
			? ["trace_proof_timestamp_missing"]
			: []),
	];
	const status: TraceFreshnessCoverage["status"] =
		proofGroups.length === 0
			? "no_data"
			: freshnessRate >= ACTIVITY_REVIEW_TRACE_FRESHNESS_TARGET
				? "met"
				: freshnessRate >= ACTIVITY_REVIEW_TRACE_FRESHNESS_TARGET / 2
					? "warning"
					: "breach";

	return {
		status,
		targetMaxLagMs: ACTIVITY_REVIEW_TRACE_FRESHNESS_MAX_LAG_MS,
		freshnessRate,
		proofGroups: proofGroups.length,
		freshGroups,
		staleGroups,
		missingProofTimestampGroups,
		maxLagMs,
		latestAuditAt,
		latestProofAt,
		warnings,
	};
}
