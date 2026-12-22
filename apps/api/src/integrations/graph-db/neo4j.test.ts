import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { createNeo4jGraphClient } from "./neo4j";
import { createHttpClient, runCypherWithParams } from "./neo4j-http";
import type { GraphFact } from "./projection-records";
import type { GraphSyncEdge } from "./types";

const config = {
	uri: "neo4j+s://example.neo4j.io",
	user: "neo4j",
	password: "secret",
};
const { client, writer } = createNeo4jGraphClient(config);

function queryData(fields: string[] = [], values: unknown[][] = []) {
	return Response.json({ data: { fields, values } }, { status: 202 });
}

function mockFetch() {
	const fetchMock = vi.fn<typeof fetch>(async () => queryData());
	vi.stubGlobal("fetch", fetchMock);
	return fetchMock;
}

const unstampedFact: GraphFact = {
	id: "fact-1",
	orgId: "org-1",
	tediId: null,
	domainId: null,
	content: "fact-1",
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

const unstampedEdge: GraphSyncEdge = {
	id: "edge-1",
	orgId: "org-1",
	sourceFactId: "source",
	targetFactId: "target",
	relationType: "related_to",
	strength: 0.7,
	context: null,
	updatedAt: null,
};

function requestBodies(fetchMock: ReturnType<typeof mockFetch>) {
	return fetchMock.mock.calls.map(
		([, init]) =>
			JSON.parse(String(init?.body)) as {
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
		...config,
		uri: "bolt+ssc://h",
	});

	expect(endpoint).toBe("https://h/db/neo4j/query/v2");
});

describe("Neo4j projection writer", () => {
	it("rejects unverifiable fact and edge batches before any graph mutation", async () => {
		const fetchMock = mockFetch();

		await expect(writer.upsertFacts?.([unstampedFact])).rejects.toThrow(
			"verified fact batches require a stable projectionEpoch",
		);
		await expect(writer.upsertEdges?.([unstampedEdge])).rejects.toThrow(
			"verified edge batches require a stable projectionEpoch",
		);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("collapses batched edges with the same endpoints to the last one", async () => {
		const fetchMock = mockFetch().mockImplementation(async () =>
			queryData(["written"], [[1]]),
		);
		const first = { ...unstampedEdge, projectionEpoch: "e1" };
		const second = { ...first, id: "edge-2" };

		await writer.upsertEdges?.([first, second]);

		const batchIds = requestBodies(fetchMock).map(({ parameters }) =>
			(parameters.edges as Array<{ id: string }>).map(({ id }) => id),
		);
		expect(batchIds).toEqual([["edge-2"], ["edge-2"]]);
	});

	it("tenant-scopes edge deletion and rejects arbitrary relationship labels", async () => {
		const fetchMock = mockFetch();

		await writer.deleteEdge("source", "target", "requires", "org-1");
		await expect(
			writer.deleteEdge("source", "target", "not_allowed", "org-1"),
		).rejects.toThrow("Unknown fact relation type");
		expect(requestBodies(fetchMock)).toEqual([
			{
				statement: expect.stringMatching(
					/\([^)]*orgId: \$orgId[^)]*\)-\[[^\]]*:REQUIRES\]->\([^)]*orgId: \$orgId[^)]*\)/,
				),
				parameters: {
					sourceFactId: "source",
					targetFactId: "target",
					orgId: "org-1",
				},
			},
		]);
	});
});

describe("Neo4j Query API transport", () => {
	const query = (signal?: AbortSignal) =>
		runCypherWithParams(config, "RETURN 1 AS ok", {}, signal);

	it("surfaces Cypher errors returned with Query API status 202", async () => {
		mockFetch().mockResolvedValueOnce(
			Response.json(
				{
					errors: [
						{
							code: "Neo.ClientError.Statement.SyntaxError",
							message: "Invalid input",
						},
					],
				},
				{ status: 202 },
			),
		);
		await expect(query()).rejects.toThrow(
			"Neo.ClientError.Statement.SyntaxError: Invalid input",
		);
	});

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
			vi.spyOn(AbortSignal, "timeout").mockReturnValue(timeout.signal);
			mockFetch().mockImplementationOnce(async (_input, init) => {
				const controller = source === "timeout" ? timeout : caller;
				controller.abort(reason);
				init?.signal?.throwIfAborted();
				return queryData();
			});

			await expect(query(withCaller ? caller.signal : undefined)).rejects.toBe(
				reason,
			);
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
		mockFetch().mockResolvedValueOnce(new Response(body, { status: 502 }));

		await expect(query()).rejects.toThrow(
			/^Neo4j Query API 502: <html>x{1,472}…$/,
		);
		expect(cancel).toHaveBeenCalledOnce();
		expect(chunksSent).toBeLessThan(totalChunks);
	});

	it.each([
		{ reason: "missing rows", data: { fields: ["ok"] } },
		{
			reason: "row width mismatch",
			data: { fields: ["first", "second"], values: [[1]] },
		},
	])("rejects malformed success data: $reason", async ({ data }) => {
		mockFetch().mockResolvedValueOnce(Response.json({ data }, { status: 202 }));
		await expect(query()).rejects.toThrow("malformed query data");
	});
});

describe("Neo4j structural refresh", () => {
	const refresh = () =>
		client.refreshStructuralEmbeddings("org-1", {
			attemptKey: "current-owner",
		});
	const catalog = (...names: string[]) =>
		queryData(
			["graphName"],
			names.map((name) => [name]),
		);

	it("drops only bounded stale projections under the exact tenant prefix before refresh", async () => {
		const staleGraphNames = [
			"fact-refresh-org-1-old-owner-a",
			"fact-refresh-org-1-old-owner-b",
		];
		const fetchMock = mockFetch().mockResolvedValueOnce(
			catalog(...staleGraphNames),
		);

		await refresh();

		const [listing, ...mutations] = requestBodies(fetchMock);
		expect(listing?.statement).toContain(
			"graphName STARTS WITH $projectionPrefix",
		);
		expect(listing?.statement).toContain(
			"graphName <> $excludedProjectionName",
		);
		expect(listing?.statement).toContain("LIMIT $limit");
		expect(listing?.parameters).toMatchObject({
			projectionPrefix: "fact-refresh-org-1-",
			excludedProjectionName: "fact-refresh-org-1-current-owner",
			limit: 33,
		});
		expect(mutations.slice(0, staleGraphNames.length)).toMatchObject(
			staleGraphNames.map((projectionName) => ({
				statement: expect.stringContaining("gds.graph.drop"),
				parameters: { projectionName },
			})),
		);
		expect(
			mutations.find(({ statement }) => statement.includes("gds.graph.project"))
				?.parameters.graphName,
		).toBe("fact-refresh-org-1-current-owner");
	});

	it("rejects an out-of-prefix stale projection before dropping anything", async () => {
		const fetchMock = mockFetch().mockResolvedValueOnce(
			catalog("fact-refresh-org-10-other-owner"),
		);

		await expect(refresh()).rejects.toThrow("unsafe stale projection");
		expect(fetchMock).toHaveBeenCalledTimes(1);
	});

	it("stops before the current refresh when a stale projection drop fails", async () => {
		const fetchMock = mockFetch()
			.mockResolvedValueOnce(catalog("fact-refresh-org-1-old-owner"))
			.mockResolvedValueOnce(
				new Response("catalog unavailable", { status: 503 }),
			);

		await expect(refresh()).rejects.toThrow("503");
		const [, ...mutations] = requestBodies(fetchMock);
		expect(mutations).toMatchObject([
			{
				statement: expect.stringContaining("gds.graph.drop"),
				parameters: { projectionName: "fact-refresh-org-1-old-owner" },
			},
		]);
	});
});
