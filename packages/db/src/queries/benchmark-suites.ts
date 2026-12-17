import { coreTable } from "../core-store/client";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, count, eq } from "drizzle-orm";
import type { DbClient } from "../client";
import {
	type GraphBenchmarkEdge,
	type GraphBenchmarkPath,
	type GraphRetrievalBenchmarkCase,
	type GraphRetrievalBenchmarkSuite,
	graphRetrievalBenchmarkCases as schemaGraphRetrievalBenchmarkCases,
	graphRetrievalBenchmarkSuites as schemaGraphRetrievalBenchmarkSuites,
} from "../schema/graph-retrieval-benchmarks";

export type GraphRetrievalBenchmarkErrorReason =
	| "case_conflict"
	| "case_count_mismatch"
	| "graduation_conflict"
	| "incomplete_pair"
	| "run_conflict"
	| "run_not_found"
	| "suite_conflict"
	| "suite_not_found"
	| "suite_not_locked"
	| "suite_retired";

export class GraphRetrievalBenchmarkError extends Error {
	constructor(
		readonly reason: GraphRetrievalBenchmarkErrorReason,
		message: string,
	) {
		super(message);
		this.name = "GraphRetrievalBenchmarkError";
	}
}

export async function createGraphRetrievalBenchmarkSuite(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		name: string;
		version: number;
		split: "validation" | "locked_test" | "canary";
		sourceCommit?: string | null;
		artifactUri?: string | null;
		createdByType:
			| "user"
			| "tedi"
			| "service"
			| "api_key"
			| "external_agent"
			| "system";
		createdById: string;
		createdAt: string;
	},
): Promise<GraphRetrievalBenchmarkSuite> {
	const graphRetrievalBenchmarkSuites = coreTable(
		db,
		schemaGraphRetrievalBenchmarkSuites,
	);
	const [created] = await db
		.insert(graphRetrievalBenchmarkSuites)
		.values({
			...input,
			sourceCommit: input.sourceCommit ?? null,
			artifactUri: input.artifactUri ?? null,
			status: "draft",
			revision: 0,
			caseCount: 0,
			createdAt: input.createdAt,
			updatedAt: input.createdAt,
		})
		.onConflictDoNothing()
		.returning();
	if (created) return created;

	const [existing] = await db
		.select()
		.from(graphRetrievalBenchmarkSuites)
		.where(
			and(
				eq(graphRetrievalBenchmarkSuites.organizationId, input.organizationId),
				eq(graphRetrievalBenchmarkSuites.name, input.name),
				eq(graphRetrievalBenchmarkSuites.version, input.version),
			),
		)
		.limit(1);
	if (
		existing?.id === input.id &&
		existing.split === input.split &&
		existing.createdByType === input.createdByType &&
		existing.createdById === input.createdById
	) {
		return existing;
	}
	throw new GraphRetrievalBenchmarkError(
		"suite_conflict",
		"Suite name/version already identifies a different definition",
	);
}

export async function getGraphRetrievalBenchmarkSuite(
	db: DbClient,
	input: { organizationId: string; suiteId: string },
): Promise<GraphRetrievalBenchmarkSuite | null> {
	const graphRetrievalBenchmarkSuites = coreTable(
		db,
		schemaGraphRetrievalBenchmarkSuites,
	);
	const [row] = await db
		.select()
		.from(graphRetrievalBenchmarkSuites)
		.where(
			and(
				eq(graphRetrievalBenchmarkSuites.organizationId, input.organizationId),
				eq(graphRetrievalBenchmarkSuites.id, input.suiteId),
			),
		)
		.limit(1);
	return row ?? null;
}

/**
 * Inserts one immutable case. The migration trigger checks `suiteRevision` and
 * atomically increments the suite revision/case count after insertion.
 */
export async function addGraphRetrievalBenchmarkCase(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		suiteId: string;
		expectedSuiteRevision: number;
		caseKey: string;
		query: string;
		anchorFactIds?: string[];
		expectedFactIds: string[];
		expectedEdges?: GraphBenchmarkEdge[];
		expectedPaths?: GraphBenchmarkPath[];
		forbiddenFactIds?: string[];
		validAt: string;
		answerRubric?: Record<string, JsonValue>;
		artifactUri?: string | null;
		tags?: string[];
		difficulty?: "basic" | "intermediate" | "advanced" | "adversarial";
		checksum: string;
		createdAt: string;
	},
): Promise<GraphRetrievalBenchmarkCase> {
	const graphRetrievalBenchmarkCases = coreTable(
		db,
		schemaGraphRetrievalBenchmarkCases,
	);
	try {
		const [created] = await db
			.insert(graphRetrievalBenchmarkCases)
			.values({
				id: input.id,
				organizationId: input.organizationId,
				suiteId: input.suiteId,
				suiteRevision: input.expectedSuiteRevision,
				caseKey: input.caseKey,
				query: input.query,
				anchorFactIds: input.anchorFactIds ?? [],
				expectedFactIds: input.expectedFactIds,
				expectedEdges: input.expectedEdges ?? [],
				expectedPaths: input.expectedPaths ?? [],
				forbiddenFactIds: input.forbiddenFactIds ?? [],
				validAt: input.validAt,
				answerRubric: input.answerRubric ?? {},
				artifactUri: input.artifactUri ?? null,
				tags: input.tags ?? [],
				difficulty: input.difficulty ?? "intermediate",
				checksum: input.checksum,
				createdAt: input.createdAt,
			})
			.returning();
		if (!created) throw new Error("Case insert returned no row");
		return created;
	} catch {
		const [existing] = await db
			.select()
			.from(graphRetrievalBenchmarkCases)
			.where(
				and(
					eq(graphRetrievalBenchmarkCases.suiteId, input.suiteId),
					eq(graphRetrievalBenchmarkCases.caseKey, input.caseKey),
				),
			)
			.limit(1);
		if (
			existing?.id === input.id &&
			existing.organizationId === input.organizationId &&
			existing.checksum === input.checksum
		) {
			return existing;
		}
		throw new GraphRetrievalBenchmarkError(
			"case_conflict",
			"Case is duplicate, suite is locked, or suite revision changed",
		);
	}
}

export async function listGraphRetrievalBenchmarkCases(
	db: DbClient,
	input: {
		organizationId: string;
		suiteId: string;
		limit?: number;
	},
): Promise<GraphRetrievalBenchmarkCase[]> {
	const graphRetrievalBenchmarkCases = coreTable(
		db,
		schemaGraphRetrievalBenchmarkCases,
	);
	return db
		.select()
		.from(graphRetrievalBenchmarkCases)
		.where(
			and(
				eq(graphRetrievalBenchmarkCases.organizationId, input.organizationId),
				eq(graphRetrievalBenchmarkCases.suiteId, input.suiteId),
			),
		)
		.orderBy(graphRetrievalBenchmarkCases.caseKey)
		.limit(Math.max(1, Math.min(1000, Math.trunc(input.limit ?? 500))));
}

export function isEligiblePathGraphRetrievalBenchmarkCase(
	benchmarkCase: Pick<
		GraphRetrievalBenchmarkCase,
		"anchorFactIds" | "expectedPaths"
	>,
): boolean {
	return (
		benchmarkCase.anchorFactIds.length > 0 &&
		benchmarkCase.expectedPaths.some(
			(path) =>
				path.factIds.length >= 2 &&
				path.edges.length >= 1 &&
				path.edges.length === path.factIds.length - 1,
		)
	);
}

export async function lockGraphRetrievalBenchmarkSuite(
	db: DbClient,
	input: {
		organizationId: string;
		suiteId: string;
		expectedRevision: number;
		minimumCaseCount: number;
		definitionChecksum: string;
		lockedAt: string;
	},
): Promise<GraphRetrievalBenchmarkSuite> {
	const graphRetrievalBenchmarkCases = coreTable(
		db,
		schemaGraphRetrievalBenchmarkCases,
	);
	const graphRetrievalBenchmarkSuites = coreTable(
		db,
		schemaGraphRetrievalBenchmarkSuites,
	);
	const [suite] = await db
		.select()
		.from(graphRetrievalBenchmarkSuites)
		.where(
			and(
				eq(graphRetrievalBenchmarkSuites.organizationId, input.organizationId),
				eq(graphRetrievalBenchmarkSuites.id, input.suiteId),
			),
		)
		.limit(1);
	if (!suite) {
		throw new GraphRetrievalBenchmarkError(
			"suite_not_found",
			"Benchmark suite was not found",
		);
	}
	if (suite.status !== "draft") {
		if (
			suite.status === "locked" &&
			suite.definitionChecksum === input.definitionChecksum
		) {
			return suite;
		}
		throw new GraphRetrievalBenchmarkError(
			suite.status === "retired" ? "suite_retired" : "suite_conflict",
			`Benchmark suite is ${suite.status}`,
		);
	}
	const [actual] = await db
		.select({ value: count() })
		.from(graphRetrievalBenchmarkCases)
		.where(
			and(
				eq(graphRetrievalBenchmarkCases.organizationId, input.organizationId),
				eq(graphRetrievalBenchmarkCases.suiteId, input.suiteId),
			),
		);
	const actualCount = Number(actual?.value ?? 0);
	if (
		suite.revision !== input.expectedRevision ||
		suite.caseCount !== actualCount ||
		actualCount < Math.max(1, input.minimumCaseCount) ||
		input.definitionChecksum.trim().length === 0
	) {
		throw new GraphRetrievalBenchmarkError(
			"case_count_mismatch",
			"Suite revision/case count changed or minimum locked sample is not met",
		);
	}
	const [locked] = await db
		.update(graphRetrievalBenchmarkSuites)
		.set({
			status: "locked",
			definitionChecksum: input.definitionChecksum,
			lockedAt: input.lockedAt,
			updatedAt: input.lockedAt,
		})
		.where(
			and(
				eq(graphRetrievalBenchmarkSuites.organizationId, input.organizationId),
				eq(graphRetrievalBenchmarkSuites.id, input.suiteId),
				eq(graphRetrievalBenchmarkSuites.status, "draft"),
				eq(graphRetrievalBenchmarkSuites.revision, input.expectedRevision),
				eq(graphRetrievalBenchmarkSuites.caseCount, actualCount),
			),
		)
		.returning();
	if (!locked) {
		throw new GraphRetrievalBenchmarkError(
			"suite_conflict",
			"Suite was changed concurrently before lock",
		);
	}
	return locked;
}
