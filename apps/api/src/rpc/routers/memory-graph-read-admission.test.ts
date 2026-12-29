import { createRouterClient } from "@orpc/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	getBacklog: vi.fn(),
	getClient: vi.fn(),
	getFactsByIds: vi.fn(),
	getGdsRefreshedAt: vi.fn(),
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
vi.mock(
	"@tedix/db/queries/graph-projection-maintenance",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/graph-projection-maintenance")
		>()),
		getGraphGdsRefreshedAt: mocks.getGdsRefreshedAt,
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

vi.mock("../../services/decision-reader", () => ({
	resolveDecisionReader: async () => ({ userIds: [] }),
	resolveFactReader: async () => ({ userIds: [] }),
}));
vi.mock("@tedix/db/queries/rationale-records/reads", () => ({
	listReadableRationaleIds: async (
		_db: unknown,
		_organizationId: string,
		ids: string[],
	) => new Set(ids),
}));
vi.mock("@tedix/db/queries/memory-graph/facts", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/memory-graph/facts")
	>()),
	getFactsByIds: mocks.getFactsByIds,
}));

import { graphVisualization } from "./memory-graph/graph-queries";
import { graphCausalChain } from "./memory-graph/graph-reads";
import { getGraphReadState } from "./memory-graph/graph-read-state";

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
		repairPhase: "complete" as const,
		repairHighWater: 12,
		lastCertifiedAt: new Date().toISOString(),
		...overrides,
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.getClient.mockReturnValue(graphClient);
	mocks.getReadiness.mockResolvedValue(readiness());
	mocks.getGdsRefreshedAt.mockResolvedValue(new Date().toISOString());
	mocks.getBacklog.mockResolvedValue({
		cursor: 12,
		highWaterSequence: 12,
		pendingCount: 0,
		poisonedCount: 0,
	});
});

it("keeps GDS reads open behind graph updates until the results are too old", async () => {
	mocks.getReadiness.mockResolvedValue(
		readiness({
			state: "catching_up",
			reason: "outbox_backlog_pending",
			gdsWatermark: 11,
		}),
	);
	const recent = await getGraphReadState(context, { requiresGds: true });
	expect(recent.meta).toMatchObject({
		degraded: false,
		source: "neo4j",
		projectionState: "catching_up",
	});
	const base = await getGraphReadState(context);
	expect(base.meta.degraded).toBe(true);

	mocks.getGdsRefreshedAt.mockResolvedValue(
		new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(),
	);
	const old = await getGraphReadState(context, { requiresGds: true });
	expect(old.meta).toMatchObject({
		degraded: true,
		projectionReason: "gds_results_too_old",
	});
});

it("blocks GDS reads whose results belong to another generation", async () => {
	mocks.getReadiness.mockResolvedValueOnce(
		readiness({ gdsEpoch: "generation-old" }),
	);
	const stale = await getGraphReadState(context, { requiresGds: true });
	expect(stale.meta.degraded).toBe(true);
	expect(mocks.getReadiness).toHaveBeenCalledWith(db, "org-1");
	expect(mocks.getBacklog).toHaveBeenCalledWith(db, "org-1");

	const current = await getGraphReadState(context, { requiresGds: true });
	expect(current.meta.degraded).toBe(false);
});

it("reports a disabled projection without reading readiness or the outbox", async () => {
	mocks.getClient.mockReturnValue(null);

	const { meta } = await getGraphReadState(context);

	expect(meta.projectionState).toBe("disabled");
	expect(meta.degraded).toBe(true);
	expect(mocks.getReadiness).not.toHaveBeenCalled();
	expect(mocks.getBacklog).not.toHaveBeenCalled();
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
	const factNodes = ["stored", "missing", "waiting"].map((id) => ({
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
		{
			id: "waiting",
			organizationId: "org-1",
			visibility: "org",
			topicKey: "learning-feed:lesson:reports",
			reviewStatus: "pending",
			content: "A rule no one approved",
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
