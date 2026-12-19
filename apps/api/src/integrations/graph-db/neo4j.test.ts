import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import type { GraphFact, GraphSyncEdge } from "./types";
import { createNeo4jGraphClient } from "./neo4j";
import { createHttpClient, runCypherWithParams } from "./neo4j-http";

function response(fields: string[] = [], values: unknown[][] = []): Response {
	return new Response(JSON.stringify({ data: { fields, values } }), {
		status: 202,
		headers: { "content-type": "application/json" },
	});
}

function fact(id: string, orgId = "org-1"): GraphFact {
	return {
		id,
		orgId,
		tediId: null,
		domainId: null,
		content: id,
		summary: null,
		factType: "technical",
		confidence: 0.8,
		validTo: null,
		archivedAt: null,
		priority: "active",
		visibility: "org",
		accessCount: 0,
		usageCount: 0,
		createdAt: null,
		updatedAt: null,
	};
}

function edge(
	id: string,
	relationType: GraphSyncEdge["relationType"],
): GraphSyncEdge {
	return {
		id,
		orgId: "org-1",
		sourceFactId: `${id}-source`,
		targetFactId: `${id}-target`,
		relationType,
		strength: 0.7,
		context: null,
		updatedAt: null,
	};
}

function requestBodies(fetchMock: ReturnType<typeof vi.fn>) {
	return fetchMock.mock.calls.map(
		([, init]) =>
			JSON.parse((init as RequestInit).body as string) as {
				statement: string;
				parameters: Record<string, unknown>;
			},
	);
}

afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it("uses HTTPS for bolt+ssc Query API endpoints", () => {
	const { endpoint } = createHttpClient({
		uri: "bolt+ssc://h",
		user: "neo4j",
		password: "secret",
	});

	expect(endpoint).toBe("https://h/db/neo4j/query/v2");
});

describe("Neo4j projection writer", () => {
	it("rejects unverifiable fact and edge batches before any graph mutation", async () => {
		const fetchMock = vi.fn(async () => response());
		vi.stubGlobal("fetch", fetchMock);
		const { writer } = createNeo4jGraphClient({
			uri: "neo4j+s://example.neo4j.io",
			user: "neo4j",
			password: "secret",
		});

		await expect(writer.upsertFacts?.([fact("fact-1")])).rejects.toThrow(
			"verified fact batches require a stable projectionEpoch",
		);
		await expect(
			writer.upsertEdges?.([edge("edge-1", "related_to")]),
		).rejects.toThrow("verified edge batches require a stable projectionEpoch");
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("collapses batched edges with the same endpoints to the last one", async () => {
		const fetchMock = vi.fn(async () => response(["written"], [[1]]));
		vi.stubGlobal("fetch", fetchMock);
		const { writer } = createNeo4jGraphClient({
			uri: "neo4j+s://example.neo4j.io",
			user: "neo4j",
			password: "secret",
		});
		const first = { ...edge("edge-1", "related_to"), projectionEpoch: "e1" };
		const second = { ...first, id: "edge-2" };

		await writer.upsertEdges?.([first, second]);

		const bodies = requestBodies(fetchMock);
		expect(bodies).toHaveLength(2);
		for (const body of bodies) {
			const rows = body.parameters.edges as Array<{ id: string }>;
			expect(rows.map((row) => row.id)).toEqual(["edge-2"]);
		}
	});

	it("tenant-scopes edge deletion and rejects arbitrary relationship labels", async () => {
		const fetchMock = vi.fn(async () => response());
		vi.stubGlobal("fetch", fetchMock);
		const { writer } = createNeo4jGraphClient({
			uri: "neo4j+s://example.neo4j.io",
			user: "neo4j",
			password: "secret",
		});

		await writer.deleteEdge("source", "target", "requires", "org-1");
		const [body] = requestBodies(fetchMock);
		expect(body!.statement).toContain(
			"MATCH (a:Fact {id: $sourceFactId, orgId: $orgId})-[r:REQUIRES]->(b:Fact {id: $targetFactId, orgId: $orgId})",
		);
		expect(body!.parameters).toEqual({
			sourceFactId: "source",
			targetFactId: "target",
			orgId: "org-1",
		});

		await expect(
			writer.deleteEdge("source", "target", "not_allowed", "org-1"),
		).rejects.toThrow("Unknown fact relation type");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("surfaces Cypher errors returned with Query API status 202", async () => {
		const fetchMock = vi.fn(async () => {
			return new Response(
				JSON.stringify({
					errors: [
						{
							code: "Neo.ClientError.Statement.SyntaxError",
							message: "Invalid input",
						},
					],
				}),
				{
					status: 202,
					headers: { "content-type": "application/json" },
				},
			);
		});
		vi.stubGlobal("fetch", fetchMock);
		const { writer } = createNeo4jGraphClient({
			uri: "neo4j+s://example.neo4j.io",
			user: "neo4j",
			password: "secret",
		});

		await expect(
			writer.upsertTedi({
				id: "tedi-1",
				orgId: "org-1",
				slug: "cto",
				name: "CTO",
			}),
		).rejects.toThrow("Neo.ClientError.Statement.SyntaxError: Invalid input");
	});
});

describe("Neo4j Query API transport", () => {
	it.each([
		{ source: "timeout", withCaller: false },
		{ source: "timeout", withCaller: true },
		{ source: "caller", withCaller: true },
	])(
		"aborts fetch from $source (caller signal: $withCaller)",
		async ({ source, withCaller }) => {
			const timeout = new AbortController();
			const caller = new AbortController();
			const reason = new Error(`${source} aborted`);
			const timeoutSignal = vi
				.spyOn(AbortSignal, "timeout")
				.mockReturnValue(timeout.signal);
			vi.stubGlobal(
				"fetch",
				async (_input: RequestInfo, init?: RequestInit) => {
					const controller = source === "timeout" ? timeout : caller;
					controller.abort(reason);
					init?.signal?.throwIfAborted();
					return response();
				},
			);

			await expect(
				runCypherWithParams(
					{
						uri: "neo4j+s://example.neo4j.io",
						user: "neo4j",
						password: "secret",
					},
					"RETURN 1 AS ok",
					{},
					withCaller ? caller.signal : undefined,
				),
			).rejects.toBe(reason);
			expect(timeoutSignal).toHaveBeenCalledWith(30_000);
		},
	);

	it("limits the preview and cancels a multi-megabyte HTTP error body", async () => {
		const chunk = new TextEncoder().encode("<html>".padEnd(64 * 1024, "x"));
		const totalChunks = 48;
		let chunksSent = 0;
		const cancel = vi.fn();
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				controller.enqueue(chunk);
				if (++chunksSent === totalChunks) controller.close();
			},
			cancel,
		});
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(body, { status: 502 })),
		);

		await expect(
			runCypherWithParams(
				{
					uri: "neo4j+s://example.neo4j.io",
					user: "neo4j",
					password: "secret",
				},
				"RETURN 1 AS ok",
				{},
			),
		).rejects.toThrow(/^Neo4j Query API 502: <html>x{1,472}…$/);
		expect(cancel).toHaveBeenCalledOnce();
		expect(chunksSent).toBeLessThan(totalChunks);
	});

	it("rejects malformed success envelopes instead of treating them as empty data", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(JSON.stringify({ data: { fields: ["ok"] } }), {
						status: 202,
						headers: { "content-type": "application/json" },
					}),
			),
		);

		await expect(
			runCypherWithParams(
				{
					uri: "neo4j+s://example.neo4j.io",
					user: "neo4j",
					password: "secret",
				},
				"RETURN 1 AS ok",
				{},
			),
		).rejects.toThrow("malformed query data");
	});

	it("rejects success rows whose width disagrees with the field manifest", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => response(["first", "second"], [[1]])),
		);

		await expect(
			runCypherWithParams(
				{
					uri: "neo4j+s://example.neo4j.io",
					user: "neo4j",
					password: "secret",
				},
				"RETURN 1 AS first, 2 AS second",
				{},
			),
		).rejects.toThrow("malformed query data");
	});
});

describe("Neo4j persisted algorithm reads", () => {
	it("drops only bounded stale projections under the exact tenant prefix before refresh", async () => {
		const staleGraphNames = [
			"fact-refresh-org-1-old-owner-a",
			"fact-refresh-org-1-old-owner-b",
		];
		const fetchMock = vi.fn(async (_input, init) => {
			const body = JSON.parse(String((init as RequestInit).body)) as {
				statement: string;
			};
			return body.statement.includes("gds.graph.list")
				? response(
						["graphName"],
						staleGraphNames.map((name) => [name]),
					)
				: response();
		});
		vi.stubGlobal("fetch", fetchMock);
		const { client } = createNeo4jGraphClient({
			uri: "neo4j+s://example.neo4j.io",
			user: "neo4j",
			password: "secret",
		});
		const beforeStep = vi.fn(async () => {});

		await client.refreshStructuralEmbeddings("org-1", {
			epoch: "generation-a",
			sourceWatermark: 12,
			attemptKey: "current-owner",
			beforeStep,
		});

		const bodies = requestBodies(fetchMock);
		expect(bodies[0]?.statement).toContain("gds.graph.list");
		expect(bodies[0]?.statement).toContain(
			"graphName STARTS WITH $projectionPrefix",
		);
		expect(bodies[0]?.parameters).toEqual({
			projectionPrefix: "fact-refresh-org-1-",
			excludedProjectionName: "fact-refresh-org-1-current-owner",
			limit: 33,
		});
		expect(
			bodies.slice(1, 3).map((body) => body.parameters.projectionName),
		).toEqual(staleGraphNames);
		expect(bodies[3]?.parameters.projectionName).toBe(
			"fact-refresh-org-1-current-owner",
		);
		expect(
			bodies.some(
				(body) =>
					body.parameters.projectionName === "fact-refresh-org-10-old-owner",
			),
		).toBe(false);
		expect(beforeStep).toHaveBeenCalledTimes(bodies.length - 1);
	});

	it("rejects an out-of-prefix stale projection before dropping anything", async () => {
		const fetchMock = vi.fn(async () =>
			response(["graphName"], [["fact-refresh-org-10-other-owner"]]),
		);
		vi.stubGlobal("fetch", fetchMock);
		const { client } = createNeo4jGraphClient({
			uri: "neo4j+s://example.neo4j.io",
			user: "neo4j",
			password: "secret",
		});

		await expect(
			client.refreshStructuralEmbeddings("org-1", {
				attemptKey: "current-owner",
			}),
		).rejects.toThrow("unsafe stale projection");

		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("stops before the current refresh when a stale projection drop fails", async () => {
		let call = 0;
		const fetchMock = vi.fn(async () => {
			call += 1;
			if (call === 1) {
				return response(["graphName"], [["fact-refresh-org-1-old-owner"]]);
			}
			return new Response("catalog unavailable", { status: 503 });
		});
		vi.stubGlobal("fetch", fetchMock);
		const { client } = createNeo4jGraphClient({
			uri: "neo4j+s://example.neo4j.io",
			user: "neo4j",
			password: "secret",
		});

		await expect(
			client.refreshStructuralEmbeddings("org-1", {
				attemptKey: "current-owner",
			}),
		).rejects.toThrow("503");

		const bodies = requestBodies(fetchMock);
		expect(bodies).toHaveLength(2);
		expect(bodies[1]?.parameters.projectionName).toBe(
			"fact-refresh-org-1-old-owner",
		);
		expect(
			bodies.some((body) => body.statement.includes("gds.graph.project")),
		).toBe(false);
	});
});
