import assert from "node:assert/strict";
import {
	AgentMcpRuntime,
	callMcpCredentialApi,
	mcpCredentialResolveInput,
	writeDiscoveryCacheMetric,
	toTediToolRuntimeEvent,
} from "./mcp-client-runtime";

const observed = [
	{ innerCallId: "exec:0", receipt: { kind: "docs_file_observation" } },
];
const delegatedTurn = {
	runId: "child-run",
	homeRunId: "home-run",
	workItemId: "work-1",
};
assert.deepEqual(
	mcpCredentialResolveInput(
		"tedi-1",
		"https://gateway.mcp.tedix.dev/mcp",
		delegatedTurn,
	),
	{
		tediId: "tedi-1",
		serverUrl: "https://gateway.mcp.tedix.dev/mcp",
		delegatedTurn,
	},
);
const mapped = toTediToolRuntimeEvent(
	{
		kind: "tool.completed",
		sequence: 401,
		idSuffix: "tool.0.completed",
		conversationId: "conversation",
		runId: "run",
		payload: { readObservations: observed, tediId: "attacker" },
	},
	"canonical-tedi",
	"2026-09-22T12:00:00.000Z",
);
assert.equal(mapped.tediId, "canonical-tedi");
assert.equal(mapped.runId, "run");
assert.equal(mapped.conversationId, "conversation");
assert.deepEqual(mapped.payload, {
	readObservations: observed,
	tediId: "attacker",
});

const discoveryPoints: AnalyticsEngineDataPoint[] = [];
writeDiscoveryCacheMetric(
	{
		writeDataPoint: (point) => {
			if (point) discoveryPoints.push(point);
		},
	},
	{
		outcome: "miss",
		endpoint: "https://srv.example/mcp",
		modern: true,
		ttlMs: 0,
		digest: "sha256:result",
	},
	{ organizationId: "org-1", tediId: "tedi-1" },
);
assert.deepEqual(discoveryPoints, [
	{
		blobs: [
			"mcp_discovery_cache",
			"miss",
			"https://srv.example/mcp",
			"modern",
			"sha256:result",
			"org-1",
			"tedi-1",
		],
		doubles: [0],
		indexes: ["org-1"],
	},
]);

assert.doesNotThrow(() =>
	writeDiscoveryCacheMetric(
		{
			writeDataPoint: () => {
				throw new Error("analytics unavailable");
			},
		},
		{
			outcome: "hit",
			endpoint: "https://srv.example/mcp",
			modern: false,
			ttlMs: 5000,
		},
		{ tediId: "tedi-1" },
	),
);

await callMcpCredentialApi({
	apiUrl: "http://localhost:8787",
	path: "mcpCredentials/resolve",
	tediId: "tedi-2",
	body: mcpCredentialResolveInput(
		"tedi-2",
		"https://example.mcp.tedix.dev/mcp",
	),
	fetch: async (_input, init) => {
		const headers = new Headers(init?.headers);
		assert.deepEqual(JSON.parse(String(init?.body)), {
			json: {
				tediId: "tedi-2",
				serverUrl: "https://example.mcp.tedix.dev/mcp",
			},
		});
		assert.equal(headers.has("X-Tedix-Org-Id"), false);
		assert.equal(headers.has("X-Tedix-Organization-Id"), false);
		assert.equal(headers.has("Authorization"), false);
		return Response.json({ json: { headers: {} } });
	},
});

// Adapter correlation preserves an explicit absent binding instead of borrowing a sibling.
const invocationRuntime = new AgentMcpRuntime(
	{} as Cloudflare.Env,
	"tedi",
	"org",
);
const forwarded: Array<unknown> = [];
(
	invocationRuntime as unknown as {
		core: {
			executeTool: (
				name: string,
				args: unknown,
				opts?: unknown,
			) => Promise<unknown>;
		};
	}
).core.executeTool = async (_name, _args, opts) => {
	forwarded.push(opts);
	return "done";
};
await invocationRuntime.executeTool("tedix_mcp_code", {}, { binding: null });
await invocationRuntime.executeTool(
	"tedix_mcp_code",
	{},
	{ binding: undefined },
);
await invocationRuntime.executeTool("tedix_mcp_code", {});
const invocationSignal = new AbortController().signal;
await invocationRuntime.executeTool(
	"tedix_mcp_code",
	{},
	{ binding: null, signal: invocationSignal },
);
assert.deepEqual(forwarded, [
	{ binding: null },
	{ binding: null },
	undefined,
	{ binding: null, signal: invocationSignal },
]);
await invocationRuntime.executeTool(
	"tedix_mcp_code",
	{},
	{ resultAudience: "machine" },
);
assert.deepEqual(forwarded.at(-1), { resultAudience: "machine" });

// A failed listServers read on a fresh runtime falls back to the last good list.
const storedServers = new Map<string, unknown>();
const serverListStore = {
	get: async (key: string) => storedServers.get(key),
	put: async (key: string, value: unknown) => {
		storedServers.set(key, value);
	},
} as unknown as Pick<DurableObjectStorage, "get" | "put">;
let listServersStatus = 200;
const listServersEnv = {
	API_URL: "https://api.tedix.dev",
	API_SERVICE: {
		fetch: async (request: Request) => {
			if (listServersStatus !== 200) {
				return Response.json(
					{ json: { code: "SERVICE_UNAVAILABLE", message: "retry" } },
					{ status: listServersStatus },
				);
			}
			assert.equal(
				request.url,
				"https://api.tedix.dev/rpc/mcpCredentials/listServers",
			);
			assert.equal(request.method, "POST");
			assert.equal(request.headers.get("X-Service-Binding"), "true");
			assert.equal(request.headers.get("X-Tedix-Tedi-Id"), "tedi");
			assert.equal(request.headers.get("X-Tedix-Org-Id"), "org");
			assert.equal(request.headers.has("X-Tedix-Organization-Id"), false);
			assert.equal(request.headers.has("Authorization"), false);
			assert.deepEqual(await request.json(), { json: { tediId: "tedi" } });
			return Response.json({
				json: {
					servers: [
						{ serverId: "docs", url: "https://docs.mcp.tedix.dev/mcp" },
					],
				},
			});
		},
	},
} as unknown as Cloudflare.Env;
type ServerListReader = { fetchAssignedServers(): Promise<unknown> };
const listRuntime = (store?: typeof serverListStore) =>
	new AgentMcpRuntime(
		listServersEnv,
		"tedi",
		"org",
		undefined,
		undefined,
		undefined,
		store,
	) as unknown as ServerListReader;
const docsServer = [
	{
		serverId: "docs",
		url: "https://docs.mcp.tedix.dev/mcp",
		transport: "streamable-http",
	},
];
assert.deepEqual(
	await listRuntime(serverListStore).fetchAssignedServers(),
	docsServer,
);
listServersStatus = 503;
assert.deepEqual(
	await listRuntime(serverListStore).fetchAssignedServers(),
	docsServer,
);
await assert.rejects(listRuntime().fetchAssignedServers());
