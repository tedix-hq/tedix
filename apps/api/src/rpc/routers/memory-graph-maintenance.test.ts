import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { auditEvents } from "@tedix/db/schema/audit-events";
import {
	graphProjectionConsumers,
	type GraphProjectionMaintenanceRun,
	graphProjectionOutbox,
	graphProjectionReadiness,
} from "@tedix/db/schema/graph-projection";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	getGraphClient,
	runCypherWithParams,
} from "../../integrations/graph-db/client";
import { repairGraphProjectionCore } from "../../services/graph-projection-repair";
import type { BaseContext } from "../orpc";
import {
	graphGdsTaskFromRun,
	graphGdsTaskId,
	validateGraphGdsMaintenanceRequest,
} from "./memory-graph/graph-gds-tasks";
import { graphMaintenance } from "./memory-graph/graph-maintenance";
import { graphSync } from "./memory-graph/graph-sync";
import { requireGraphMaintenanceAuthority } from "./memory-graph/policy-operations";

vi.mock("../../integrations/graph-db/client", () => ({
	createGraphWriter: () => ({}),
	getGraphClient: vi.fn(() => ({ isHealthy: async () => true })),
	runCypherWithParams: vi.fn(),
}));

vi.mock(
	import("../../services/graph-projection-schema"),
	async (importOriginal) => ({
		...(await importOriginal()),
		ensureGraphProjectionSchema: async () => {},
	}),
);

vi.mock(
	import("../../services/graph-projection-repair"),
	async (importOriginal) => ({
		...(await importOriginal()),
		repairGraphProjectionCore: vi.fn(),
	}),
);

it("persists the actor, organization and removal count only when orphan cleanup deletes facts", async () => {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec(schemaDdl(auditEvents));
	const db = createDbClient(createD1Facade(sqlite));
	const organizationId = "00000000-0000-4000-8000-000000000501";
	const client = createRouterClient(
		{ graph: { maintenance: graphMaintenance } },
		{
			context: {
				db,
				organizationId,
				authType: "user",
				userRole: "owner",
				userId: "owner",
				user: { sub: "owner", permissions: ["tedis:update"] },
				headers: new Headers(),
				env: { ENVIRONMENT: "test" } as CloudflareEnv,
				url: new URL(
					"https://api.tedix.test/rpc/memoryGraph/graph/maintenance",
				),
			} as BaseContext,
		},
	);
	vi.mocked(runCypherWithParams)
		.mockResolvedValueOnce([{ removed: 3 }])
		.mockResolvedValueOnce([{ removed: 0 }]);

	await expect(
		client.graph.maintenance({ operations: ["orphan_cleanup"] }),
	).resolves.toMatchObject({ orphansRemoved: 3 });
	await expect(
		client.graph.maintenance({ operations: ["orphan_cleanup"] }),
	).resolves.toMatchObject({ orphansRemoved: 0 });
	expect(await db.select().from(auditEvents)).toEqual([
		expect.objectContaining({
			organizationId,
			actorId: "owner",
			actorType: "user",
			action: "graph.orphan_cleanup",
			resourceType: "memory_graph",
			metadata: { orphansRemoved: 3 },
		}),
	]);
});

it("reports unavailable maintenance when the graph database is not configured", async () => {
	vi.mocked(getGraphClient).mockReturnValueOnce(null);
	const client = createRouterClient(graphMaintenance, {
		context: {
			organizationId: "00000000-0000-4000-8000-000000000501",
			authType: "user",
			userRole: "owner",
			userId: "owner",
			user: { sub: "owner", permissions: ["tedis:update"] },
			headers: new Headers(),
			env: { ENVIRONMENT: "test" },
			url: new URL("https://api.tedix.test/memory/graph/maintenance"),
		} as BaseContext,
	});
	await expect(client({ operations: ["stats"] })).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
		message: "Graph DB is not configured",
	});
});

it("returns CONFLICT when a second repair runs for the same organization", async () => {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec(
		schemaDdl(
			graphProjectionConsumers,
			graphProjectionOutbox,
			graphProjectionReadiness,
		),
	);
	const repairStarted = Promise.withResolvers<void>();
	const finishRepair = Promise.withResolvers<void>();
	vi.mocked(repairGraphProjectionCore).mockImplementationOnce(async () => {
		repairStarted.resolve();
		await finishRepair.promise;
		return {
			checkpoint: { phase: "domains", cursor: null },
			pagesProcessed: 1,
			domainsProjected: 0,
			factsProjected: 0,
			edgesProjected: 0,
			projectedByKind: {},
			canonicalD1QueriesUsed: 1,
			stoppedReason: "max_pages",
		};
	});

	const client = createRouterClient(
		{ graphSync },
		{
			context: {
				db: createDbClient(createD1Facade(sqlite)),
				organizationId: "00000000-0000-4000-8000-000000000501",
				authType: "user",
				userRole: "owner",
				userId: "owner",
				user: { sub: "owner", permissions: ["tedis:update"] },
				headers: new Headers(),
				env: { ENVIRONMENT: "test" } as CloudflareEnv,
				url: new URL("https://api.tedix.test/memory/graph/sync"),
			} as BaseContext,
		},
	);

	const firstRepair = client.graphSync({ maxPages: 1 });
	try {
		await Promise.race([
			repairStarted.promise,
			firstRepair.then(() => {
				throw new Error("The first repair finished before reaching the pause");
			}),
		]);
		await expect(client.graphSync({ maxPages: 1 })).rejects.toMatchObject({
			code: "CONFLICT",
		});
	} finally {
		finishRepair.resolve();
		await firstRepair;
	}
});

function completedRun(
	result: GraphProjectionMaintenanceRun["result"],
): GraphProjectionMaintenanceRun {
	return {
		id: "graph-gds-1",
		runtimeEnvironment: "production",
		organizationId: "org-1",
		operation: "gds_refresh",
		idempotencyKey: "stable-key",
		requestFingerprint: "gds_refresh:v1",
		workflowId: "graph-gds-1",
		status: "completed",
		result,
		error: null,
		cancelReason: null,
		cancelRequestedAt: null,
		createdAt: "2026-07-28T00:00:00.000Z",
		startedAt: "2026-07-28T00:00:01.000Z",
		completedAt: "2026-07-28T00:01:00.000Z",
		updatedAt: "2026-07-28T00:01:00.000Z",
	};
}

describe("graph GDS maintenance task invariants", () => {
	it("requires reindex to be isolated and caller-idempotent", () => {
		expect(() =>
			validateGraphGdsMaintenanceRequest({
				operations: ["reindex", "stats"],
				idempotencyKey: "key-1",
			}),
		).toThrow("reindex must be requested alone");
		expect(() =>
			validateGraphGdsMaintenanceRequest({ operations: ["reindex"] }),
		).toThrow("caller-stable idempotencyKey");
		expect(() =>
			validateGraphGdsMaintenanceRequest({
				operations: ["reindex"],
				idempotencyKey: "key-1",
			}),
		).not.toThrow();
		expect(() =>
			validateGraphGdsMaintenanceRequest({ operations: ["stats"] }),
		).not.toThrow();
	});

	it("separates deterministic task ids by environment and organization", async () => {
		const production = await graphGdsTaskId(
			"production",
			"org-1",
			"stable-key",
		);
		await expect(
			graphGdsTaskId("production", "org-1", "stable-key"),
		).resolves.toBe(production);
		await expect(
			graphGdsTaskId("staging", "org-1", "stable-key"),
		).resolves.not.toBe(production);
		await expect(
			graphGdsTaskId("production", "org-2", "stable-key"),
		).resolves.not.toBe(production);
	});

	it("fails closed when a completed row lacks the atomic receipt", () => {
		expect(
			graphGdsTaskFromRun(
				completedRun({
					operation: "gds_refresh",
					organizationId: "org-1",
				}),
			),
		).toMatchObject({
			status: "failed",
			result: null,
			error: "GDS refresh completed without a valid atomic receipt",
		});
		expect(
			graphGdsTaskFromRun(
				completedRun({
					operation: "gds_refresh",
					organizationId: "org-2",
					watermark: 42,
					epoch: "epoch-1",
				}),
			),
		).toMatchObject({
			status: "failed",
			result: null,
			error: "GDS refresh completed without a valid atomic receipt",
		});
	});

	it("admits only replayable owner, API-key, or scoped tedi authority", () => {
		expect(() =>
			requireGraphMaintenanceAuthority({
				authType: "service-binding",
			} as never),
		).toThrow("owner/admin or mcp:memory.admin");
		expect(() =>
			requireGraphMaintenanceAuthority({
				authType: "tedi",
				tediId: "tedi-1",
				tediScopes: ["mcp:memory.admin"],
			} as never),
		).not.toThrow();
		expect(() =>
			requireGraphMaintenanceAuthority({
				authType: "apikey",
				apiKey: { scopes: ["mcp:memory.admin"] },
			} as never),
		).not.toThrow();
		expect(() =>
			requireGraphMaintenanceAuthority({
				authType: "service-binding",
				externalAgentPrincipalId: "agent-1",
			} as never),
		).toThrow("External agents");
	});
});
