import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	getBacklog: vi.fn(),
	getClient: vi.fn(),
	getFactsByIds: vi.fn(),
	getReadiness: vi.fn(),
	runCypherWithParams: vi.fn(),
}));

vi.mock(
	"@tedix/db/queries/graph-projection/backlog",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/graph-projection/backlog")
		>()),
		getGraphProjectionBacklogStats: mocks.getBacklog,
	}),
);
vi.mock(
	"@tedix/db/queries/graph-projection/readiness",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/graph-projection/readiness")
		>()),
		getGraphProjectionReadState: mocks.getReadiness,
	}),
);

vi.mock("../../integrations/graph-db/client", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../../integrations/graph-db/client")>();
	return {
		...actual,
		getGraphClient: mocks.getClient,
		runCypherWithParams: mocks.runCypherWithParams,
	};
});

vi.mock("@tedix/db/queries/memory-graph/facts", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/memory-graph/facts")
	>()),
	getFactsByIds: mocks.getFactsByIds,
}));

import { graphVisualization } from "./memory-graph/graph-queries";
import { graphCausalChain } from "./memory-graph/graph-reads";
import {
	getContextAssemblyGraphClient,
	getGraphReadState,
} from "./memory-graph/graph-read-state";

const db = {} as BaseContext["db"];
const env = {} as CloudflareEnv;
const context = {
	db,
	env,
	organizationId: "org-1",
} as BaseContext;
const graphClient = { isHealthy: vi.fn(async () => true) };

function readiness(overrides: Record<string, unknown> = {}) {
	return {
		state: "ready" as const,
		reason: null,
		persistedWatermark: 12,
		gdsWatermark: 12,
		projectionEpoch: "generation-a",
		gdsEpoch: "generation-a",
		nodeMismatchCount: 0,
		edgeMismatchCount: 0,
		lifecycleMismatchCount: 0,
		repairId: "repair-1",
		repairPhase: "complete" as const,
		repairCursor: null,
		repairHighWater: 12,
		repairStartedAt: "2026-07-27T05:00:00.000Z",
		lastCertifiedAt: new Date().toISOString(),
		...overrides,
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.getClient.mockReturnValue(graphClient);
	mocks.getReadiness.mockResolvedValue(readiness());
	mocks.getBacklog.mockResolvedValue({
		cursor: 12,
		highWaterSequence: 12,
		pendingCount: 0,
		retryCount: 0,
		poisonedCount: 0,
		oldestPendingAt: null,
	});
});

describe("context assembly graph admission", () => {
	it("omits graph boosts when GDS is stale despite a certified base projection", async () => {
		mocks.getReadiness.mockResolvedValue(
			readiness({
				gdsWatermark: 11,
				gdsEpoch: "generation-old",
			}),
		);

		await expect(
			getContextAssemblyGraphClient(context),
		).resolves.toBeUndefined();
		expect(mocks.getReadiness).toHaveBeenCalledWith(db, "org-1");
		expect(mocks.getBacklog).toHaveBeenCalledWith(db, "org-1");
	});

	it("provides the graph client only for a matching certified GDS snapshot", async () => {
		await expect(getContextAssemblyGraphClient(context)).resolves.toBe(
			graphClient,
		);
	});
});

describe("graph reads with the projection turned off", () => {
	it("answers turned off without touching Neo4j or the outbox", async () => {
		mocks.getClient.mockReturnValue(null);

		const { meta } = await getGraphReadState(context);

		expect(meta).toMatchObject({
			graphConfigured: false,
			projectionState: "disabled",
			projectionReason: "graph_view_turned_off",
			degraded: true,
			source: "none",
		});
		expect(mocks.getReadiness).not.toHaveBeenCalled();
		expect(mocks.getBacklog).not.toHaveBeenCalled();
	});
});

it("keeps the path from the starting decision to visible evidence", async () => {
	const decisionId = "decision";
	const type = "fact" as const;
	const graphResponse = {
		decisionId,
		nodes: [
			{ id: "shared", type, label: "Graph copy", depth: 1 },
			{ id: "private", type, label: "Private evidence", depth: 1 },
		],
		edges: ["shared", "private"].map((id) => ({
			source: decisionId,
			target: id,
			relationType: "informed_by",
		})),
	};
	mocks.getClient.mockReturnValue({
		...graphClient,
		getCausalChain: vi.fn().mockResolvedValue(graphResponse),
	});
	mocks.getFactsByIds.mockResolvedValue([
		{
			id: "shared",
			organizationId: "org-1",
			visibility: "shared",
			content: "Current evidence",
		},
		{
			id: "private",
			organizationId: "org-1",
			visibility: "private",
			tediId: "peer",
		},
	]);
	const client = createRouterClient(
		{ causalChain: graphCausalChain },
		{
			context: {
				...context,
				authType: "user",
				headers: new Headers(),
				url: new URL("https://example.test/memory/graph/causal-chain"),
				user: { permissions: ["tedis:read"], roles: [], sub: "example" },
			} as BaseContext,
		},
	);
	const result = await client.causalChain({ decisionId });
	expect(result.nodes).toEqual([
		{ id: "shared", type, label: "Current evidence", depth: 1 },
	]);
	expect(result.edges).toEqual([graphResponse.edges[0]]);
});

it("removes graph-only facts and their edges from cross-tedi visualization", async () => {
	const tedi = { id: "owner", type: "tedi", label: "Owner", properties: {} };
	const factNodes = ["stored", "missing"].map((id) => ({
		id,
		type: "fact",
		label: "Graph copy",
		properties: {},
	}));
	const edges = factNodes.map(({ id }) => ({
		source: tedi.id,
		target: id,
		type: "OWNS_FACT",
		properties: {},
	}));
	mocks.runCypherWithParams.mockResolvedValue([
		{ nodes: [tedi, ...factNodes], edges },
	]);
	mocks.getFactsByIds.mockResolvedValue([
		{
			id: "stored",
			organizationId: "org-1",
			tediId: tedi.id,
			domainId: null,
			factType: "observation",
			confidence: 0.9,
			priority: "normal",
			visibility: "shared",
			content: "Stored fact",
		},
	]);
	const client = createRouterClient(
		{ visualization: graphVisualization },
		{
			context: {
				...context,
				authType: "user",
				headers: new Headers(),
				url: new URL("https://example.test/memory/graph/visualization"),
				user: { permissions: ["tedis:read"], roles: [], sub: "example" },
			} as BaseContext,
		},
	);

	const result = await client.visualization({ view: "cross_tedi" });

	expect(result.nodes.map(({ id, label }) => ({ id, label }))).toEqual([
		{ id: "owner", label: "Owner" },
		{ id: "stored", label: "Stored fact" },
	]);
	expect(result.edges).toEqual([edges[0]]);
});
