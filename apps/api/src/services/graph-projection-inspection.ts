/// <reference path="../../worker-configuration.d.ts" />

import { safeExceptionTopology } from "../lib/safe-log-metadata";
import type { DbClient } from "@tedix/db/client";
import {
	type GraphProjectionBacklogStats,
	getGraphProjectionBacklogStats,
} from "@tedix/db/queries/graph-projection/backlog";
import {
	type GraphProjectionReadState,
	getGraphProjectionReadState,
} from "@tedix/db/queries/graph-projection/readiness";
import {
	type GraphProjectionManagedCountAttempt,
	getGraphProjectionCanonicalEdgeSample,
	getGraphProjectionCanonicalLifecycleSample,
	getGraphProjectionCanonicalManagedCounts,
	getGraphProjectionCanonicalSample,
	getGraphProjectionManagedCountAttempt,
} from "@tedix/db/queries/graph-projection-health";
import {
	GRAPH_PROJECTION_EDGE_SAMPLE_LIMIT,
	GRAPH_PROJECTION_LIFECYCLE_SAMPLE_LIMIT,
	GRAPH_PROJECTION_SAMPLE_LIMIT,
	type GraphProjectionManagedCounts,
} from "@tedix/db/queries/graph-projection-health-types";
import { getGraphClient } from "../integrations/graph-db/client";
import {
	assessGraphProjectionCoverage,
	assessGraphProjectionEdgeParity,
	assessGraphProjectionLifecycleParity,
	assessGraphProjectionManagedCounts,
} from "../integrations/graph-projection-health";
import {
	readGraphProjectionEdgeRows,
	readGraphProjectionManagedCounts,
	readGraphProjectionRows,
} from "../integrations/graph-projection-health-reads";
import type {
	GraphProjectionCoverageDiagnostic,
	GraphProjectionEdgeDiagnostic,
	GraphProjectionLifecycleDiagnostic,
	GraphProjectionManagedCountDiagnostic,
} from "../integrations/graph-projection-health-types";
import { projectionBacklogState } from "./graph-projection-backlog-state";
import {
	GRAPH_PROJECTION_SCHEMA_VERSION,
	type GraphProjectionSchemaState,
	readGraphProjectionSchemaState,
} from "./graph-projection-schema";

export type GraphProjectionInspection = {
	configured: boolean;
	transportHealthy: boolean;
	checkedAt: string;
	readiness: GraphProjectionReadState | null;
	backlog: GraphProjectionBacklogStats;
	facts: GraphProjectionCoverageDiagnostic;
	edges: GraphProjectionEdgeDiagnostic;
	lifecycle: GraphProjectionLifecycleDiagnostic;
	managedCounts: GraphProjectionManagedCountDiagnostic;
	/** Where `managedCounts` came from, for the certification that follows. */
	managedCountCheck: {
		source: "counted" | "reused" | "skipped";
		/** Whether the projection side was read, so the two sides were compared. */
		compared: boolean;
		previous: GraphProjectionManagedCountAttempt | null;
	};
	schema: GraphProjectionSchemaState;
	parityPasses: boolean;
};

const EMPTY_MANAGED_COUNTS: GraphProjectionManagedCounts = {
	facts: 0,
	edges: 0,
	domains: 0,
	tedis: 0,
	decisions: 0,
	decisionOutcomes: 0,
	decisionOwners: 0,
	decisionCompletions: 0,
	knowledgeEntries: 0,
	skills: 0,
	tediExpertise: 0,
	capabilities: 0,
	capabilityLinks: 0,
	entities: 0,
	entityResolutions: 0,
};

/**
 * The exact managed-count inventory reads every canonical row of the org
 * (34k rationale records and 30k facts per check for the largest org on
 * 2026-10-12), so the drain's per-tick certification runs it once per UTC
 * hour. A count that does not certify leaves `lastCertifiedAt` in the earlier
 * hour; `managedCountStep` decides whether the next tick counts again.
 */
function managedCountsDue(
	lastCertifiedAt: string | null | undefined,
	checkedAt: string,
): boolean {
	return lastCertifiedAt?.slice(0, 13) !== checkedAt.slice(0, 13);
}

/** Inventories in a row that may fail to certify before ticks stop recounting for the hour. */
const GRAPH_PROJECTION_MANAGED_COUNT_QUICK_RETRIES = 3;

/**
 * What a drain tick does about the exact inventory once certification is
 * possible. An inventory that does not certify is repeated on the next tick,
 * so a count that raced a write recovers within minutes. After
 * GRAPH_PROJECTION_MANAGED_COUNT_QUICK_RETRIES such inventories in a row the
 * tick reuses the stored counts until the next UTC hour: a projection that
 * stayed out of parity was otherwise counted on every two-minute tick (749
 * inventories of about 200k rows each on 16 Nov 2026).
 */
function managedCountStep(input: {
	lastCertifiedAt: string | null | undefined;
	checkedAt: string;
	previous: Pick<
		GraphProjectionManagedCountAttempt,
		"checkedAt" | "attempts"
	> | null;
}): "skip" | "count" | "reuse" {
	if (!managedCountsDue(input.lastCertifiedAt, input.checkedAt)) return "skip";
	const { previous } = input;
	return previous &&
		previous.attempts >= GRAPH_PROJECTION_MANAGED_COUNT_QUICK_RETRIES &&
		previous.checkedAt.slice(0, 13) === input.checkedAt.slice(0, 13)
		? "reuse"
		: "count";
}

export type GraphProjectionInspectionInput = {
	db: DbClient;
	env: CloudflareEnv;
	organizationId: string;
	checkedAt?: string;
	/** "hourly" skips the exact inventory when this hour already certified. */
	managedCounts?: "exact" | "hourly";
};

export async function inspectGraphProjection(
	input: GraphProjectionInspectionInput,
): Promise<GraphProjectionInspection> {
	const checkedAt = input.checkedAt ?? new Date().toISOString();
	const readiness = await getGraphProjectionReadState(
		input.db,
		input.organizationId,
	);
	const backlog = await getGraphProjectionBacklogStats(
		input.db,
		input.organizationId,
	);
	const graphClient = getGraphClient(input.env);
	const configured = graphClient !== null;
	const transportHealthy = graphClient
		? await graphClient.isHealthy().catch(() => false)
		: false;
	// A drain tick cannot certify while the projection is unconfigured,
	// unreachable, behind or unrepaired, so the inventory would only repeat a
	// known "not ready".
	let managedCountSource: GraphProjectionInspection["managedCountCheck"]["source"] =
		"counted";
	let previousAttempt: GraphProjectionManagedCountAttempt | null = null;
	if (input.managedCounts === "hourly") {
		managedCountSource = "skipped";
		if (
			configured &&
			transportHealthy &&
			projectionBacklogState(readiness, backlog).certifiable &&
			managedCountsDue(readiness?.lastCertifiedAt, checkedAt)
		) {
			previousAttempt = await getGraphProjectionManagedCountAttempt(
				input.db,
				input.organizationId,
			);
			managedCountSource =
				managedCountStep({
					lastCertifiedAt: readiness?.lastCertifiedAt,
					checkedAt,
					previous: previousAttempt,
				}) === "reuse"
					? "reused"
					: "counted";
		}
	}
	const countManaged = managedCountSource === "counted";
	const reusedAttempt =
		managedCountSource === "reused" ? previousAttempt : null;
	const [
		canonicalFacts,
		canonicalEdges,
		canonicalLifecycle,
		canonicalManagedCounts,
	] = await Promise.all([
		getGraphProjectionCanonicalSample(
			input.db,
			input.organizationId,
			GRAPH_PROJECTION_SAMPLE_LIMIT,
		),
		getGraphProjectionCanonicalEdgeSample(
			input.db,
			input.organizationId,
			GRAPH_PROJECTION_EDGE_SAMPLE_LIMIT,
		),
		getGraphProjectionCanonicalLifecycleSample(
			input.db,
			input.organizationId,
			GRAPH_PROJECTION_LIFECYCLE_SAMPLE_LIMIT,
		),
		countManaged
			? getGraphProjectionCanonicalManagedCounts(input.db, input.organizationId)
			: (reusedAttempt?.canonical ?? EMPTY_MANAGED_COUNTS),
	]);
	let projectedFacts: Awaited<ReturnType<typeof readGraphProjectionRows>> = [];
	let projectedLifecycle: Awaited<ReturnType<typeof readGraphProjectionRows>> =
		[];
	let projectedEdges: Awaited<ReturnType<typeof readGraphProjectionEdgeRows>> =
		[];
	let projectedManagedCounts = reusedAttempt?.projected ?? EMPTY_MANAGED_COUNTS;
	let schema: GraphProjectionSchemaState = {
		version: GRAPH_PROJECTION_SCHEMA_VERSION,
		constraints: [],
		complete: false,
	};
	let projectionReadable = transportHealthy;
	if (transportHealthy) {
		try {
			[
				projectedFacts,
				projectedLifecycle,
				projectedEdges,
				projectedManagedCounts,
				schema,
			] = await Promise.all([
				readGraphProjectionRows(
					input.env,
					input.organizationId,
					canonicalFacts.map((fact) => fact.id),
				),
				readGraphProjectionRows(
					input.env,
					input.organizationId,
					canonicalLifecycle.map((fact) => fact.id),
				),
				readGraphProjectionEdgeRows(
					input.env,
					input.organizationId,
					canonicalEdges,
				),
				countManaged
					? readGraphProjectionManagedCounts(input.env, input.organizationId)
					: projectedManagedCounts,
				readGraphProjectionSchemaState(input.env),
			]);
		} catch (error) {
			projectionReadable = false;
			console.warn("[GraphDB] Projection certification read failed", {
				exception: safeExceptionTopology(error),
			});
		}
	}
	const facts = assessGraphProjectionCoverage({
		canonicalFacts,
		projectedFacts,
		configured,
		transportHealthy: projectionReadable,
		checkedAt,
		sampleLimit: GRAPH_PROJECTION_SAMPLE_LIMIT,
	});
	const edges = assessGraphProjectionEdgeParity({
		canonicalEdges,
		projectedEdges,
		transportHealthy: projectionReadable,
	});
	const lifecycle = assessGraphProjectionLifecycleParity({
		canonicalFacts: canonicalLifecycle,
		projectedFacts: projectedLifecycle,
		transportHealthy: projectionReadable,
	});
	// Reused counts stand for the tick that took them: if that tick could not
	// read the projection, nothing was compared and the gate stays closed.
	const managedCountsCompared =
		projectionReadable && (reusedAttempt?.compared ?? true);
	const managedCounts = assessGraphProjectionManagedCounts({
		canonical: canonicalManagedCounts,
		projected: projectedManagedCounts,
		transportHealthy: managedCountsCompared,
	});
	return {
		configured,
		transportHealthy,
		checkedAt,
		readiness,
		backlog,
		facts,
		edges,
		lifecycle,
		managedCounts,
		managedCountCheck: {
			source: managedCountSource,
			compared: managedCountsCompared,
			previous: previousAttempt,
		},
		schema,
		parityPasses:
			facts.passesGate &&
			edges.passesGate &&
			lifecycle.passesGate &&
			managedCounts.passesGate &&
			schema.complete,
	};
}
