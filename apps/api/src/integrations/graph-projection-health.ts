import type {
	GraphProjectionCanonicalEdge,
	GraphProjectionCanonicalFact,
	GraphProjectionCanonicalLifecycleFact,
} from "@tedix/db/queries/graph-projection-health";
import type { GraphProjectionManagedCounts } from "@tedix/db/queries/graph-projection-health-types";
import type {
	GraphProjectionCoverageDiagnostic,
	GraphProjectionEdgeDiagnostic,
	GraphProjectionEdgeRow,
	GraphProjectionFactDiagnostic,
	GraphProjectionLifecycleDiagnostic,
	GraphProjectionManagedCountDiagnostic,
	GraphProjectionRow,
} from "./graph-projection-health-types";

export const GRAPH_PROJECTION_MIN_SAMPLE_COVERAGE_RATIO = 0.95;
export const GRAPH_PROJECTION_MAX_LAG_MS = 5 * 60 * 1000;

export function assessGraphProjectionManagedCounts(input: {
	canonical: GraphProjectionManagedCounts;
	projected: GraphProjectionManagedCounts;
	transportHealthy: boolean;
}): GraphProjectionManagedCountDiagnostic {
	const mismatches = (
		Object.keys(input.canonical) as Array<keyof GraphProjectionManagedCounts>
	)
		.map((kind) => ({
			kind,
			canonicalCount: input.canonical[kind],
			projectedCount: input.projected[kind],
			delta: input.projected[kind] - input.canonical[kind],
		}))
		.filter((item) => item.delta !== 0);
	return {
		authority: "d1",
		passesGate: input.transportHealthy && mismatches.length === 0,
		canonical: input.canonical,
		projected: input.projected,
		mismatches,
	};
}

function parseTimestamp(value: string | null): number | null {
	if (!value) return null;
	const parsed = Date.parse(value);
	return Number.isFinite(parsed) ? parsed : null;
}

function latestTimestamp(values: Array<string | null>): string | null {
	let latest: { value: string; timestamp: number } | null = null;
	for (const value of values) {
		const timestamp = parseTimestamp(value);
		if (
			value &&
			timestamp !== null &&
			(!latest || timestamp > latest.timestamp)
		) {
			latest = { value, timestamp };
		}
	}
	return latest?.value ?? null;
}

export function assessGraphProjectionCoverage(input: {
	canonicalFacts: GraphProjectionCanonicalFact[];
	projectedFacts: GraphProjectionRow[];
	configured: boolean;
	transportHealthy: boolean;
	checkedAt?: string;
	sampleLimit: number;
	minSampleCoverageRatio?: number;
	maxProjectionLagMs?: number;
}): GraphProjectionCoverageDiagnostic {
	const checkedAt = input.checkedAt ?? new Date().toISOString();
	const checkedAtMs = parseTimestamp(checkedAt) ?? Date.now();
	const minSampleCoverageRatio =
		input.minSampleCoverageRatio ?? GRAPH_PROJECTION_MIN_SAMPLE_COVERAGE_RATIO;
	const maxProjectionLagMs =
		input.maxProjectionLagMs ?? GRAPH_PROJECTION_MAX_LAG_MS;
	const projectedByFactId = new Map(
		input.projectedFacts.map((row) => [row.factId, row]),
	);

	const facts = input.canonicalFacts.map((canonical) => {
		const projected = projectedByFactId.get(canonical.id);
		const projectedAt = projected?.projectedUpdatedAt ?? null;
		const canonicalAtMs = parseTimestamp(canonical.canonicalUpdatedAt);
		const projectedAtMs = parseTimestamp(projectedAt);
		const ageMs =
			canonicalAtMs === null ? null : Math.max(0, checkedAtMs - canonicalAtMs);
		const lagMs =
			canonicalAtMs === null || projectedAtMs === null
				? null
				: Math.max(0, canonicalAtMs - projectedAtMs);

		let status: GraphProjectionFactDiagnostic["status"];
		if (!projected?.projectedFactId) {
			status =
				ageMs !== null && ageMs <= maxProjectionLagMs
					? "within_lag_allowance"
					: "missing_overdue";
		} else if (projectedAtMs === null) {
			status = "stale_overdue";
		} else if (lagMs !== null && lagMs > maxProjectionLagMs) {
			status = "stale_overdue";
		} else if (lagMs !== null && lagMs > 0) {
			status = "within_lag_allowance";
		} else {
			status = "current";
		}

		return {
			factId: canonical.id,
			canonicalUpdatedAt: canonical.canonicalUpdatedAt,
			projectedUpdatedAt: projectedAt,
			lagMs,
			status,
		};
	});

	const projectedCount = facts.filter(
		(fact) => projectedByFactId.get(fact.factId)?.projectedFactId,
	).length;
	const missingCount = facts.length - projectedCount;
	const staleCount = facts.filter(
		(fact) =>
			Boolean(projectedByFactId.get(fact.factId)?.projectedFactId) &&
			fact.status === "stale_overdue",
	).length;
	const overdueCount = facts.filter((fact) =>
		["missing_overdue", "stale_overdue"].includes(fact.status),
	).length;
	const sampleCoverageRatio =
		facts.length === 0 ? null : projectedCount / facts.length;
	const observedLag = facts
		.map((fact) => fact.lagMs)
		.filter((lag): lag is number => lag !== null);

	let gateStatus: GraphProjectionCoverageDiagnostic["gateStatus"];
	if (!input.configured || !input.transportHealthy) {
		gateStatus = "unavailable";
	} else if (facts.length === 0) {
		gateStatus = "insufficient_data";
	} else if (
		(sampleCoverageRatio ?? 0) >= minSampleCoverageRatio &&
		overdueCount === 0
	) {
		gateStatus = "passing";
	} else {
		gateStatus = "failing";
	}

	return {
		authority: "d1",
		gateStatus,
		passesGate: gateStatus === "passing",
		checkedAt,
		sampleLimit: input.sampleLimit,
		sampleSize: facts.length,
		projectedCount,
		missingCount,
		staleCount,
		overdueCount,
		sampleCoverageRatio,
		newestCanonicalAt: latestTimestamp(
			facts.map((fact) => fact.canonicalUpdatedAt),
		),
		newestProjectedAt: latestTimestamp(
			facts.map((fact) => fact.projectedUpdatedAt),
		),
		maxObservedLagMs:
			observedLag.length === 0 ? null : Math.max(...observedLag),
		thresholds: { minSampleCoverageRatio, maxProjectionLagMs },
		facts,
	};
}

export function assessGraphProjectionEdgeParity(input: {
	canonicalEdges: GraphProjectionCanonicalEdge[];
	projectedEdges: GraphProjectionEdgeRow[];
	transportHealthy: boolean;
}): GraphProjectionEdgeDiagnostic {
	const projectedById = new Map(
		input.projectedEdges.map((edge) => [edge.edgeId, edge]),
	);
	const edges = input.canonicalEdges.map((canonical) => {
		const projected = projectedById.get(canonical.id);
		let status: "current" | "missing" | "mismatched";
		if (!projected?.projectedEdgeId) {
			status = "missing";
		} else if (
			projected.projectedSourceFactId !== canonical.sourceFactId ||
			projected.projectedTargetFactId !== canonical.targetFactId ||
			projected.projectedRelationType !== canonical.relationType
		) {
			status = "mismatched";
		} else {
			status = "current";
		}
		return {
			edgeId: canonical.id,
			sourceFactId: canonical.sourceFactId,
			targetFactId: canonical.targetFactId,
			relationType: canonical.relationType,
			status,
		};
	});
	const projectedCount = edges.filter(
		(edge) => edge.status !== "missing",
	).length;
	const missingCount = edges.filter((edge) => edge.status === "missing").length;
	const mismatchCount = edges.filter(
		(edge) => edge.status === "mismatched",
	).length;
	return {
		authority: "d1",
		passesGate:
			input.transportHealthy && missingCount === 0 && mismatchCount === 0,
		sampleSize: edges.length,
		projectedCount,
		missingCount,
		mismatchCount,
		sampleCoverageRatio:
			edges.length === 0 ? null : projectedCount / edges.length,
		edges,
	};
}

export function assessGraphProjectionLifecycleParity(input: {
	canonicalFacts: GraphProjectionCanonicalLifecycleFact[];
	projectedFacts: GraphProjectionRow[];
	transportHealthy: boolean;
}): GraphProjectionLifecycleDiagnostic {
	const projectedById = new Map(
		input.projectedFacts.map((fact) => [fact.factId, fact]),
	);
	const facts = input.canonicalFacts.map((canonical) => {
		const projected = projectedById.get(canonical.id);
		let status: "current" | "missing" | "mismatched";
		if (!projected?.projectedFactId) {
			status = "missing";
		} else if (
			projected.projectedValidTo !== canonical.validTo ||
			projected.projectedArchivedAt !== canonical.archivedAt
		) {
			status = "mismatched";
		} else {
			status = "current";
		}
		return {
			factId: canonical.id,
			canonicalValidTo: canonical.validTo,
			projectedValidTo: projected?.projectedValidTo ?? null,
			canonicalArchivedAt: canonical.archivedAt,
			projectedArchivedAt: projected?.projectedArchivedAt ?? null,
			status,
		};
	});
	const projectedCount = facts.filter(
		(fact) => fact.status !== "missing",
	).length;
	const missingCount = facts.filter((fact) => fact.status === "missing").length;
	const mismatchCount = facts.filter(
		(fact) => fact.status === "mismatched",
	).length;
	return {
		authority: "d1",
		passesGate:
			input.transportHealthy && missingCount === 0 && mismatchCount === 0,
		sampleSize: facts.length,
		projectedCount,
		missingCount,
		mismatchCount,
		facts,
	};
}
