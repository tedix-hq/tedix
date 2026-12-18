import { coreTable } from "../core-store/client";
import { and, eq } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	type GraphBenchmarkProjectionSnapshot,
	type GraphRetrievalBenchmarkRun,
	graphRetrievalBenchmarkRuns as schemaGraphRetrievalBenchmarkRuns,
} from "../schema/graph-retrieval-benchmarks";
import { GraphRetrievalBenchmarkError } from "./benchmark-suites";

export interface StartGraphRetrievalBenchmarkRunInput {
	id: string;
	organizationId: string;
	suiteId: string;
	suiteChecksum: string;
	pairedRunKey: string;
	variant: "baseline" | "graph";
	retrievalPolicyVersion: string;
	harnessVersionId?: string | null;
	modelProvider: string;
	modelId: string;
	modelVersion: string;
	projectionSnapshot: GraphBenchmarkProjectionSnapshot;
	seed: number;
	traceArtifactUri?: string | null;
	startedAt: string;
}

const projectionSnapshotFields: Array<keyof GraphBenchmarkProjectionSnapshot> =
	[
		"configured",
		"healthy",
		"passesGate",
		"state",
		"projectionEpoch",
		"persistedWatermark",
		"gdsWatermark",
		"gdsEpoch",
		"nodeMismatchCount",
		"edgeMismatchCount",
		"lifecycleMismatchCount",
		"entityCoverage",
		"edgeCoverage",
		"certifiedAt",
	];

function sameProjectionSnapshot(
	left: GraphBenchmarkProjectionSnapshot,
	right: GraphBenchmarkProjectionSnapshot,
): boolean {
	return projectionSnapshotFields.every(
		(field) => (left[field] ?? null) === (right[field] ?? null),
	);
}

function runMatchesStartInput(
	run: GraphRetrievalBenchmarkRun,
	input: StartGraphRetrievalBenchmarkRunInput,
): boolean {
	// Projection snapshot, trace URI, and start time are server-observed values.
	// They remain immutable on the stored row but are not client idempotency keys.
	return (
		run.id === input.id &&
		run.organizationId === input.organizationId &&
		run.suiteId === input.suiteId &&
		run.suiteChecksum === input.suiteChecksum &&
		run.pairedRunKey === input.pairedRunKey &&
		run.variant === input.variant &&
		run.retrievalPolicyVersion === input.retrievalPolicyVersion &&
		run.harnessVersionId === (input.harnessVersionId ?? null) &&
		run.modelProvider === input.modelProvider &&
		run.modelId === input.modelId &&
		run.modelVersion === input.modelVersion &&
		run.seed === input.seed
	);
}

function runInsertValues(input: StartGraphRetrievalBenchmarkRunInput) {
	return {
		...input,
		harnessVersionId: input.harnessVersionId ?? null,
		traceArtifactUri: input.traceArtifactUri ?? null,
		status: "running" as const,
	};
}

/**
 * Creates both variants in one D1 batch transaction. A retry returns the
 * already-created exact pair; a partial or definition-mismatched pair is never
 * repaired implicitly because that would destroy the immutable pairing proof.
 */
export async function startGraphRetrievalBenchmarkRunPair(
	db: DbClient,
	input: {
		baseline: StartGraphRetrievalBenchmarkRunInput & { variant: "baseline" };
		graph: StartGraphRetrievalBenchmarkRunInput & { variant: "graph" };
	},
): Promise<{
	baselineRun: GraphRetrievalBenchmarkRun;
	graphRun: GraphRetrievalBenchmarkRun;
}> {
	const graphRetrievalBenchmarkRuns = coreTable(
		db,
		schemaGraphRetrievalBenchmarkRuns,
	);
	const { baseline, graph } = input;
	const samePairDefinition =
		baseline.id !== graph.id &&
		baseline.organizationId === graph.organizationId &&
		baseline.suiteId === graph.suiteId &&
		baseline.suiteChecksum === graph.suiteChecksum &&
		baseline.pairedRunKey === graph.pairedRunKey &&
		baseline.retrievalPolicyVersion === graph.retrievalPolicyVersion &&
		(baseline.harnessVersionId ?? null) === (graph.harnessVersionId ?? null) &&
		baseline.modelProvider === graph.modelProvider &&
		baseline.modelId === graph.modelId &&
		baseline.modelVersion === graph.modelVersion &&
		sameProjectionSnapshot(
			baseline.projectionSnapshot,
			graph.projectionSnapshot,
		) &&
		baseline.seed === graph.seed &&
		baseline.startedAt === graph.startedAt;
	if (!samePairDefinition) {
		throw new GraphRetrievalBenchmarkError(
			"run_conflict",
			"Baseline and graph inputs do not define one immutable pair",
		);
	}

	try {
		const [baselineRows, graphRows] = await db.batch([
			db
				.insert(graphRetrievalBenchmarkRuns)
				.values(runInsertValues(baseline))
				.returning(),
			db
				.insert(graphRetrievalBenchmarkRuns)
				.values(runInsertValues(graph))
				.returning(),
		]);
		const baselineRun = baselineRows[0];
		const graphRun = graphRows[0];
		if (!baselineRun || !graphRun) {
			throw new Error("Atomic run-pair insert returned an incomplete pair");
		}
		return { baselineRun, graphRun };
	} catch (error) {
		const existing = await db
			.select()
			.from(graphRetrievalBenchmarkRuns)
			.where(
				and(
					eq(
						graphRetrievalBenchmarkRuns.organizationId,
						baseline.organizationId,
					),
					eq(graphRetrievalBenchmarkRuns.pairedRunKey, baseline.pairedRunKey),
				),
			)
			.limit(2);
		if (existing.length === 0) {
			throw error;
		}
		const baselineRun = existing.find((run) => run.variant === "baseline");
		const graphRun = existing.find((run) => run.variant === "graph");
		if (
			baselineRun &&
			graphRun &&
			runMatchesStartInput(baselineRun, baseline) &&
			runMatchesStartInput(graphRun, graph)
		) {
			return { baselineRun, graphRun };
		}
		throw new GraphRetrievalBenchmarkError(
			"run_conflict",
			"Run pair already exists partially, identifies another definition, or the suite is not exactly locked",
		);
	}
}
