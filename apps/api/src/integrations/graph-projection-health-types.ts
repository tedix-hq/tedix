import type { GraphProjectionManagedCounts } from "@tedix/db/queries/graph-projection-health-types";

export type GraphProjectionRow = {
	factId: string;
	projectedFactId: string | null;
	projectedUpdatedAt: string | null;
	projectedValidTo?: string | null;
	projectedArchivedAt?: string | null;
};

export type GraphProjectionEdgeRow = {
	edgeId: string;
	projectedEdgeId: string | null;
	projectedSourceFactId: string | null;
	projectedTargetFactId: string | null;
	projectedRelationType: string | null;
};

export type GraphProjectionFactDiagnostic = {
	factId: string;
	canonicalUpdatedAt: string | null;
	projectedUpdatedAt: string | null;
	lagMs: number | null;
	status:
		| "current"
		| "within_lag_allowance"
		| "missing_overdue"
		| "stale_overdue";
};

export type GraphProjectionCoverageDiagnostic = {
	authority: "d1";
	gateStatus: "passing" | "failing" | "unavailable" | "insufficient_data";
	passesGate: boolean;
	checkedAt: string;
	sampleLimit: number;
	sampleSize: number;
	projectedCount: number;
	missingCount: number;
	staleCount: number;
	overdueCount: number;
	sampleCoverageRatio: number | null;
	newestCanonicalAt: string | null;
	newestProjectedAt: string | null;
	maxObservedLagMs: number | null;
	thresholds: {
		minSampleCoverageRatio: number;
		maxProjectionLagMs: number;
	};
	facts: GraphProjectionFactDiagnostic[];
};

export type GraphProjectionEdgeDiagnostic = {
	authority: "d1";
	passesGate: boolean;
	sampleSize: number;
	projectedCount: number;
	missingCount: number;
	mismatchCount: number;
	sampleCoverageRatio: number | null;
	edges: Array<{
		edgeId: string;
		sourceFactId: string;
		targetFactId: string;
		relationType: string;
		status: "current" | "missing" | "mismatched";
	}>;
};

export type GraphProjectionLifecycleDiagnostic = {
	authority: "d1";
	passesGate: boolean;
	sampleSize: number;
	projectedCount: number;
	missingCount: number;
	mismatchCount: number;
	facts: Array<{
		factId: string;
		canonicalValidTo: string | null;
		projectedValidTo: string | null;
		canonicalArchivedAt: string | null;
		projectedArchivedAt: string | null;
		status: "current" | "missing" | "mismatched";
	}>;
};

export type GraphProjectionManagedCountDiagnostic = {
	authority: "d1";
	passesGate: boolean;
	canonical: GraphProjectionManagedCounts;
	projected: GraphProjectionManagedCounts;
	mismatches: Array<{
		kind: keyof GraphProjectionManagedCounts;
		canonicalCount: number;
		projectedCount: number;
		delta: number;
	}>;
};
