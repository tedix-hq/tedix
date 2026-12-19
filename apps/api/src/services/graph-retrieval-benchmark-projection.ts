/// <reference path="../../worker-configuration.d.ts" />

import type { DbClient } from "@tedix/db/client";
import { getGraphProjectionBacklogStats } from "@tedix/db/queries/graph-projection/backlog";
import { getGraphProjectionReadinessSnapshot } from "@tedix/db/queries/graph-retrieval-runtime";
import type { GraphBenchmarkProjectionSnapshot } from "@tedix/db/schema/graph-retrieval-benchmarks";
import { getGraphClient } from "../integrations/graph-db/client";
import { graphProjectionReadAdmission } from "./graph-projection-read-admission";
import { GraphRetrievalBenchmarkServiceError } from "./graph-retrieval-benchmark-errors";

export async function readGraphBenchmarkProjectionSnapshot(
	db: DbClient,
	env: CloudflareEnv,
	organizationId: string,
): Promise<GraphBenchmarkProjectionSnapshot> {
	const [readiness, backlog] = await Promise.all([
		getGraphProjectionReadinessSnapshot(db, organizationId),
		getGraphProjectionBacklogStats(db, organizationId),
	]);
	const graphClient = getGraphClient(env);
	const configured = graphClient !== null;
	let healthy = false;
	if (graphClient) {
		try {
			healthy = await graphClient.isHealthy();
		} catch {
			healthy = false;
		}
	}
	const mismatchesKnownAndClear =
		readiness?.nodeMismatchCount === 0 &&
		readiness.edgeMismatchCount === 0 &&
		readiness.lifecycleMismatchCount === 0;
	const watermarksMatch =
		readiness !== null &&
		readiness.persistedWatermark === backlog.highWaterSequence &&
		backlog.cursor === backlog.highWaterSequence;
	const backlogClear =
		backlog.pendingCount === 0 &&
		backlog.retryCount === 0 &&
		backlog.poisonedCount === 0;
	const admission = graphProjectionReadAdmission({
		inspection: {
			transportHealthy: healthy,
			readiness: readiness ?? null,
			backlog,
			checkedAt: new Date().toISOString(),
		},
	});
	const passesGate =
		configured &&
		admission.allowed &&
		mismatchesKnownAndClear &&
		watermarksMatch &&
		backlogClear;

	return {
		configured,
		healthy,
		passesGate,
		state: readiness?.state ?? "missing",
		projectionEpoch: readiness?.projectionEpoch ?? null,
		persistedWatermark: readiness?.persistedWatermark ?? 0,
		gdsWatermark: readiness?.gdsWatermark ?? 0,
		gdsEpoch: readiness?.gdsEpoch ?? null,
		nodeMismatchCount: readiness?.nodeMismatchCount ?? null,
		edgeMismatchCount: readiness?.edgeMismatchCount ?? null,
		lifecycleMismatchCount: readiness?.lifecycleMismatchCount ?? null,
		certifiedAt: readiness?.lastCertifiedAt ?? null,
	};
}

export async function requireCertifiedGraphBenchmarkProjection(
	db: DbClient,
	env: CloudflareEnv,
	organizationId: string,
): Promise<GraphBenchmarkProjectionSnapshot> {
	const snapshot = await readGraphBenchmarkProjectionSnapshot(
		db,
		env,
		organizationId,
	);
	if (!snapshot.passesGate) {
		throw new GraphRetrievalBenchmarkServiceError(
			"projection_not_ready",
			`Graph benchmark is disabled while projection readiness is ${snapshot.state ?? "missing"}`,
		);
	}
	return snapshot;
}
