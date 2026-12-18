import type { DbClient } from "@tedix/db/client";
import {
	addGraphRetrievalBenchmarkCase,
	createGraphRetrievalBenchmarkSuite,
	getGraphRetrievalBenchmarkSuite,
	listGraphRetrievalBenchmarkCases,
	lockGraphRetrievalBenchmarkSuite,
} from "@tedix/db/queries/benchmark-suites";
import type {
	GraphBenchmarkEdge,
	GraphBenchmarkPath,
} from "@tedix/db/schema/graph-retrieval-benchmarks";
import { toJsonRecord } from "@tedix/db/utils/json";
import { GraphRetrievalBenchmarkServiceError } from "./graph-retrieval-benchmark-errors";
import { benchmarkChecksum } from "./graph-retrieval-benchmark-harness";

async function serverCaseChecksum(input: {
	organizationId: string;
	suiteId: string;
	caseId: string;
	suiteRevision: number;
	caseKey: string;
	query: string;
	anchorFactIds: string[];
	expectedFactIds: string[];
	expectedEdges: GraphBenchmarkEdge[];
	expectedPaths: GraphBenchmarkPath[];
	forbiddenFactIds: string[];
	validAt: string;
	answerRubric: Record<string, unknown>;
	artifactUri?: string | null;
	tags: string[];
	difficulty: string;
}): Promise<string> {
	return benchmarkChecksum({
		kind: "graph_retrieval_benchmark_case_v1",
		...input,
		artifactUri: input.artifactUri ?? null,
	});
}

async function serverSuiteChecksum(input: {
	suite: {
		id: string;
		organizationId: string;
		name: string;
		version: number;
		split: string;
		revision: number;
		caseCount: number;
		sourceCommit: string | null;
		artifactUri: string | null;
	};
	cases: Array<{ id: string; caseKey: string; checksum: string }>;
}): Promise<string> {
	const suiteDefinition = {
		id: input.suite.id,
		organizationId: input.suite.organizationId,
		name: input.suite.name,
		version: input.suite.version,
		split: input.suite.split,
		revision: input.suite.revision,
		caseCount: input.suite.caseCount,
		sourceCommit: input.suite.sourceCommit,
		artifactUri: input.suite.artifactUri,
	};
	return benchmarkChecksum({
		kind: "graph_retrieval_benchmark_suite_v1",
		suite: suiteDefinition,
		cases: [...input.cases]
			.sort((left, right) => left.caseKey.localeCompare(right.caseKey))
			.map(({ id, caseKey, checksum }) => ({ id, caseKey, checksum })),
	});
}

export async function createDraftGraphBenchmark(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		name: string;
		version: number;
		split: "validation" | "locked_test" | "canary";
		sourceCommit?: string;
		artifactUri?: string;
		actor: {
			type: "user" | "tedi" | "service" | "api_key" | "external_agent";
			id: string;
		};
		now: string;
	},
) {
	return createGraphRetrievalBenchmarkSuite(db, {
		id: input.id,
		organizationId: input.organizationId,
		name: input.name,
		version: input.version,
		split: input.split,
		sourceCommit: input.sourceCommit,
		artifactUri: input.artifactUri,
		createdByType: input.actor.type,
		createdById: input.actor.id,
		createdAt: input.now,
	});
}

export async function addServerChecksummedGraphBenchmarkCase(
	db: DbClient,
	input: {
		id: string;
		organizationId: string;
		suiteId: string;
		expectedSuiteRevision: number;
		caseKey: string;
		query: string;
		anchorFactIds: string[];
		expectedFactIds: string[];
		expectedEdges: GraphBenchmarkEdge[];
		expectedPaths: GraphBenchmarkPath[];
		forbiddenFactIds: string[];
		validAt: string;
		answerRubric: Record<string, unknown>;
		artifactUri?: string;
		tags: string[];
		difficulty: "basic" | "intermediate" | "advanced" | "adversarial";
		now: string;
	},
) {
	const checksum = await serverCaseChecksum({
		organizationId: input.organizationId,
		suiteId: input.suiteId,
		caseId: input.id,
		suiteRevision: input.expectedSuiteRevision,
		caseKey: input.caseKey,
		query: input.query,
		anchorFactIds: input.anchorFactIds,
		expectedFactIds: input.expectedFactIds,
		expectedEdges: input.expectedEdges,
		expectedPaths: input.expectedPaths,
		forbiddenFactIds: input.forbiddenFactIds,
		validAt: input.validAt,
		answerRubric: input.answerRubric,
		artifactUri: input.artifactUri,
		tags: input.tags,
		difficulty: input.difficulty,
	});
	return addGraphRetrievalBenchmarkCase(db, {
		...input,
		answerRubric: toJsonRecord(input.answerRubric),
		checksum,
		createdAt: input.now,
	});
}

export async function lockServerChecksummedGraphBenchmarkSuite(
	db: DbClient,
	input: {
		organizationId: string;
		suiteId: string;
		expectedRevision: number;
		minimumCaseCount: number;
		now: string;
	},
) {
	const suite = await getGraphRetrievalBenchmarkSuite(db, input);
	if (!suite) {
		throw new GraphRetrievalBenchmarkServiceError(
			"not_found",
			"Benchmark suite was not found",
		);
	}
	const cases = await listGraphRetrievalBenchmarkCases(db, {
		organizationId: input.organizationId,
		suiteId: input.suiteId,
		limit: 1000,
	});
	const definitionChecksum = await serverSuiteChecksum({ suite, cases });
	return lockGraphRetrievalBenchmarkSuite(db, {
		...input,
		definitionChecksum,
		lockedAt: input.now,
	});
}
