import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEDIX_EXTERNAL_AGENT_WORKLOAD_AUDIENCE } from "../../packages/auth/src/workload-identity";
import { MCP_MODERN_PROTOCOL_VERSION } from "../../packages/mcp-shared/src/protocol";
import {
	checkBootstrap,
	checkConnect,
	checkGateway,
	checkHealth,
	exchangeWorkloadCredential,
	failureClass,
	githubWorkloadAssertion,
	healthProblem,
	parseArgs,
	runSmoke,
	sessionExchangeBody,
	type SmokeClient,
	WORK_LIST_CALLABLE,
	WORKLOAD_AUDIENCE,
} from "./postdeploy-smoke";

const ORG = "00000000-0000-4000-8000-000000000001";
const PRINCIPAL = "00000000-0000-4000-8000-000000000002";
const MCP_URL = "https://example-gateway.example.test/mcp";

const freshness = {
	source: "manual",
	sourceRef: "@tedix/api-contract/schemas/tools:Example",
	sourceHash: "abc123",
	syncedAt: "2026-10-01T00:00:00.000Z",
};

function descriptor(name: string, endpoint: string) {
	return {
		name,
		toolRowId: `${name}-row`,
		endpoint,
		eligible: true,
		authorized: true,
		schemaFreshness: freshness,
	};
}

function info(overrides: Record<string, unknown> = {}) {
	return {
		name: "Example gateway",
		nativeContext: {
			version: 1,
			surface: "mcp-gateway",
			appId: "app-1",
			appSlug: "example",
			organizationId: ORG,
			actor: { authType: "external_agent" },
			nativeTransportAvailable: true,
		},
		nativeCatalog: {
			status: "usable",
			search: descriptor("search_native_tools", "catalog/search"),
			describe: descriptor("get_native_tool_schema", "catalog/describe"),
		},
		...overrides,
	};
}

const workNative = descriptor(
	"example__list_work_item_cli_rows",
	"workItems/listCliProjection",
);

function healthyClient(overrides: Partial<SmokeClient> = {}): SmokeClient {
	return {
		async callTool(name) {
			if (name === "get_info") return info();
			if (name === "search_native_tools")
				return {
					results: [
						{
							callable: WORK_LIST_CALLABLE,
							authorized: true,
							native: workNative,
						},
					],
				};
			if (name === "get_native_tool_schema")
				return {
					callable: WORK_LIST_CALLABLE,
					authorized: true,
					native: workNative,
					parameters: { type: "object" },
				};
			throw new Error(`unexpected tool ${name}`);
		},
		async runCode(source) {
			const discover = {
				search: async (args: unknown) => {
					expect(args).toEqual({ query: WORK_LIST_CALLABLE, limit: 1 });
					return { results: [{ callable: WORK_LIST_CALLABLE }] };
				},
			};
			const result = await new Function("discover", `return (${source})()`)(
				discover,
			);
			return { executionId: "smoke-execution", result };
		},
		async listWork() {
			return {
				view: "board",
				data: [{ id: "x" }],
				pagination: { limit: 1, offset: 0, total: 3, hasMore: true },
			};
		},
		...overrides,
	};
}

describe("parseArgs", () => {
	test("collects repeated health URLs and gateway options", () => {
		const options = parseArgs([
			"--health",
			"https://a.example.test/health",
			"--health",
			"https://b.example.test/health",
			"--mcp-url",
			MCP_URL,
			"--organization",
			ORG,
			"--principal",
			PRINCIPAL,
		]);
		expect(options.health).toHaveLength(2);
		expect(options.mcpUrl).toBe(MCP_URL);
		expect(options.sessionKey).toBe("github-actions:tedix-postdeploy-smoke");
	});

	test("refuses a gateway without an organization and an empty run", () => {
		expect(() => parseArgs(["--mcp-url", MCP_URL])).toThrow("--organization");
		expect(() => parseArgs([])).toThrow("Nothing to check");
		expect(() => parseArgs(["--health"])).toThrow("needs a value");
		expect(() => parseArgs(["--nope", "x"])).toThrow("Unknown option");
	});
});

test.each([false, true])(
	"Connect sends both smoke calls once (failing: %s)",
	async (failing) => {
		const options = parseArgs(["--connect-url", MCP_URL]);
		const token = "example-member-credential".repeat(30);
		const calls: { method: string; args: unknown; tool: string | null }[] = [];
		const results = await checkConnect(
			options.connectUrl!,
			{
				TEDIX_CONNECT_SMOKE_BEARER_TOKEN: token,
				TEDIX_CONNECT_SMOKE_ORGANIZATION: ORG,
			},
			async (url, init) => {
				const headers = new Headers(init?.headers);
				expect(String(url)).toBe(MCP_URL);
				expect(init?.redirect).toBe("manual");
				expect(headers.get("Authorization")).toBe(`Bearer ${token}`);
				expect(headers.get("X-Tedix-Organization")).toBe(ORG);
				expect(headers.get("MCP-Protocol-Version")).toBe(
					MCP_MODERN_PROTOCOL_VERSION,
				);
				const { id, method, params } = JSON.parse(String(init?.body));
				expect(headers.get("Mcp-Method")).toBe(method);
				calls.push({
					method,
					args: params.arguments,
					tool: headers.get("Mcp-Name"),
				});
				if (failing && method === "server/discover")
					return Response.json(
						{
							error: "human_mcp_grant_unavailable",
							reason: "grant_check_failed",
						},
						{ status: 503 },
					);
				const result =
					method === "server/discover"
						? { supportedVersions: [MCP_MODERN_PROTOCOL_VERSION] }
						: failing
							? {
									isError: true,
									structuredContent: { error: `sandbox unavailable: ${token}` },
								}
							: { resultType: "complete", structuredContent: { result: 42 } };
				return Response.json({ jsonrpc: "2.0", id, result });
			},
		);
		expect(calls).toEqual([
			{ method: "server/discover", args: undefined, tool: null },
			{
				method: "tools/call",
				args: { code: "async () => 41 + 1" },
				tool: "code",
			},
		]);
		expect(results).toMatchObject([
			{
				name: "Connect sign-in (verifyMultiOrgMcpGrant)",
				ok: !failing,
				detail: failing
					? "HTTP 503: human_mcp_grant_unavailable: grant_check_failed"
					: "member grant accepted",
			},
			{
				name: "Code Mode (code)",
				ok: !failing,
				detail: failing ? "sandbox unavailable: [redacted]" : "returned 42",
			},
		]);
	},
);

describe("health", () => {
	test("needs 200 and an ok status when one is reported", () => {
		expect(healthProblem(200, '{"status":"ok"}')).toBeNull();
		expect(healthProblem(503, "")).toBe("HTTP 503");
		expect(healthProblem(200, '{"status":"degraded"}')).toBe(
			'status "degraded"',
		);
	});

	test.each([
		"",
		"plain text",
		"<!doctype html><html>SPA fallback</html>",
		"{broken",
		"null",
		"true",
		"200",
		'"ok"',
		"[]",
		'[{"status":"ok"}]',
	])("rejects a 200 response without a health object: %s", async (body) => {
		const url = "https://example.test/health";
		for (const expectedSha of [undefined, "a".repeat(40)]) {
			expect(healthProblem(200, body, expectedSha)).not.toBeNull();
			const [result] = await checkHealth(
				[url],
				async () => new Response(body),
				expectedSha ? { [url]: expectedSha } : {},
			);
			expect(result).toMatchObject({ ok: false, failureClass: "product" });
		}
	});

	test.each([undefined, "a".repeat(40)])(
		"rejects redirects to a healthy surface with expected SHA %s",
		async (expectedSha) => {
			let destinationRequests = 0;
			const destination = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch() {
					destinationRequests++;
					return Response.json({ status: "ok", deployedSha: "a".repeat(40) });
				},
			});
			const source = Bun.serve({
				hostname: "127.0.0.1",
				port: 0,
				fetch(request) {
					return new Response(null, {
						status: Number(new URL(request.url).pathname.slice(1)),
						headers: { location: new URL("/health", destination.url).href },
					});
				},
			});
			try {
				const statuses = [301, 302, 303, 307, 308];
				const urls = statuses.map(
					(status) => new URL(`/${status}`, source.url).href,
				);
				const directUrl = new URL("/health", destination.url).href;
				urls.push(directUrl);
				const results = await checkHealth(
					urls,
					fetch,
					expectedSha
						? Object.fromEntries(urls.map((url) => [url, expectedSha]))
						: {},
				);
				expect(
					results.map((result) => [result.name, result.ok, result.detail]),
				).toEqual([
					...statuses.map((status, index) => [
						`health ${urls[index]}`,
						false,
						`HTTP ${status}`,
					]),
					[`health ${directUrl}`, true, "ok"],
				]);
				expect(destinationRequests).toBe(1);
			} finally {
				source.stop(true);
				destination.stop(true);
			}
		},
	);

	test("reports each URL separately", async () => {
		const results = await checkHealth(
			["https://up.example.test/health", "https://down.example.test/health"],
			async (url) =>
				String(url).includes("down")
					? new Response("", { status: 502 })
					: Response.json({ status: "ok" }),
		);
		expect(results.map((r) => [r.ok, r.detail])).toEqual([
			[true, "ok"],
			[false, "HTTP 502"],
		]);
	});
});

describe("checkBootstrap", () => {
	test("accepts a usable catalog for the expected organization", () => {
		expect(checkBootstrap(info(), ORG)).toEqual({
			search: "search_native_tools",
			describe: "get_native_tool_schema",
		});
	});

	test("fails the way the CLI fails when the catalog is unavailable", () => {
		const unavailable = info({
			nativeCatalog: { status: "unavailable", search: null, describe: null },
		});
		expect(() => checkBootstrap(unavailable, ORG)).toThrow(
			"nativeCatalog is unavailable",
		);
	});

	test("fails without nativeContext or for another organization", () => {
		expect(() =>
			checkBootstrap(
				info({
					nativeContext: null,
					nativeCatalog: {
						status: "unavailable",
						search: null,
						describe: null,
					},
				}),
				ORG,
			),
		).toThrow("nativeContext is missing");
		expect(() =>
			checkBootstrap(info(), "00000000-0000-4000-8000-000000000009"),
		).toThrow("expected 00000000-0000-4000-8000-000000000009");
	});

	test("fails on a descriptor without schema provenance", () => {
		const search = {
			...descriptor("search_native_tools", "catalog/search"),
			schemaFreshness: { ...freshness, sourceHash: null },
		};
		const value = info();
		(value.nativeCatalog as Record<string, unknown>).search = search;
		expect(() => checkBootstrap(value, ORG)).toThrow("no schema provenance");
	});
});

test("Ship smoke exits nonzero when a changed tool violates its live outputSchema", async () => {
	const directory = await mkdtemp(join(tmpdir(), "ship-smoke-"));
	const plan = join(directory, "probes.json");
	const report = join(directory, "report.json");
	const args = { limit: 1, view: "board" };
	const calls: unknown[] = [];
	const gateway = healthyClient();
	const server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		async fetch(request) {
			const { id, method, params } = await request.json();
			let result: unknown;
			if (method === "server/discover") {
				result = { supportedVersions: [MCP_MODERN_PROTOCOL_VERSION] };
			} else {
				expect(method).toBe("tools/call");
				const name = params.name;
				let output: unknown;
				if (name === workNative.name) {
					calls.push(params.arguments);
					output = await gateway.listWork();
				} else if (name === "code") {
					output = await gateway.runCode(params.arguments.code);
				} else {
					output = await gateway.callTool(name, params.arguments);
					if (
						name === "get_native_tool_schema" &&
						params.arguments.includeOutputSchema
					)
						output = {
							...(output as object),
							annotations: { readOnlyHint: true },
							outputSchema: {
								type: "object",
								required: ["data"],
								properties: { data: { type: "string" } },
							},
						};
				}
				result = {
					resultType: "complete",
					content: [],
					structuredContent: output,
				};
			}
			return Response.json({ jsonrpc: "2.0", id, result });
		},
	});
	try {
		await Bun.write(plan, JSON.stringify({ [WORK_LIST_CALLABLE]: args }));
		const child = Bun.spawn(
			[
				process.execPath,
				join(import.meta.dir, "postdeploy-smoke.ts"),
				"--mcp-url",
				server.url.href,
				"--organization",
				ORG,
				"--mcp-schema-probes",
				plan,
				"--report",
				report,
			],
			{
				env: { TEDIX_MCP_BEARER_TOKEN: "test-smoke-token" },
				stdout: "pipe",
				stderr: "inherit",
			},
		);
		const stdout = await new Response(child.stdout).text();
		expect({ exitCode: await child.exited, stdout }).toMatchObject({
			exitCode: 1,
		});
		const receipt = await Bun.file(report).json();
		expect(receipt.ok).toBe(false);
		expect(
			receipt.results.filter((result: { ok: boolean }) => !result.ok),
		).toEqual([
			expect.objectContaining({
				name: `MCP outputSchema ${WORK_LIST_CALLABLE}`,
				failureClass: "product",
				detail: "MCP structuredContent does not validate against outputSchema",
			}),
		]);
		expect(calls).toEqual([args]);
	} finally {
		await server.stop(true);
		await rm(directory, { recursive: true, force: true });
	}
});

describe("checkGateway", () => {
	test("passes every check on a healthy gateway", async () => {
		const results = await checkGateway(healthyClient(), ORG);
		expect(results.map((r) => [r.name, r.ok])).toEqual([
			["get_info native bootstrap", true],
			["native catalog search", true],
			["native catalog describe", true],
			["work list", true],
			["code mode discover.search", true],
		]);
		expect(results[3]?.detail).toBe("1 row(s) of 3");
	});

	test("an unavailable catalog fails bootstrap and the Work list", async () => {
		const results = await checkGateway(
			healthyClient({
				async callTool(name) {
					if (name === "get_info")
						return info({
							nativeCatalog: {
								status: "unavailable",
								search: null,
								describe: null,
							},
						});
					throw new Error(`unexpected tool ${name}`);
				},
				async listWork() {
					throw new Error("Work native catalog unavailable");
				},
			}),
			ORG,
		);
		expect(results.map((r) => [r.name, r.ok])).toEqual([
			["get_info native bootstrap", false],
			["work list", false],
			["code mode discover.search", true],
		]);
	});

	test("a search row the caller may not use fails search and skips describe", async () => {
		const client = healthyClient();
		const results = await checkGateway(
			{
				...client,
				async callTool(name, args) {
					if (name === "search_native_tools")
						return {
							results: [{ callable: WORK_LIST_CALLABLE, authorized: false }],
						};
					return client.callTool(name, args);
				},
			},
			ORG,
		);
		expect(results.find((r) => r.name === "native catalog search")?.ok).toBe(
			false,
		);
		expect(results.some((r) => r.name === "native catalog describe")).toBe(
			false,
		);
	});

	test.each([
		{ label: "null", row: null },
		{ label: "empty object", row: {} },
		{ label: "error", row: { error: "catalog unavailable" } },
		{ label: "array", row: [] },
		{ label: "string", row: WORK_LIST_CALLABLE },
		{ label: "numeric callable", row: { callable: 42 } },
		{ label: "blank callable", row: { callable: " " } },
		{ label: "unqualified callable", row: { callable: "list_work_items" } },
		{ label: "invalid callable", row: { callable: "work.list items" } },
		{ label: "unrelated callable", row: { callable: "work.list_work_events" } },
		{
			label: "error with callable",
			row: { callable: WORK_LIST_CALLABLE, error: "catalog unavailable" },
		},
		{
			label: "unauthorized",
			row: { callable: WORK_LIST_CALLABLE, authorized: false },
		},
	])(
		"rejects a $label discovery row, alone or mixed with a tool",
		async ({ row }) => {
			for (const rows of [[row], [{ callable: WORK_LIST_CALLABLE }, row]]) {
				const results = await checkGateway(
					healthyClient({ runCode: async () => rows }),
					ORG,
				);
				expect(results.at(-1)).toMatchObject({
					name: "code mode discover.search",
					ok: false,
					failureClass: "product",
				});
			}
		},
	);

	test("an empty discover.search fails", async () => {
		const results = await checkGateway(
			healthyClient({ runCode: async () => [] }),
			ORG,
		);
		expect(results.at(-1)).toMatchObject({
			ok: false,
			detail: "discover.search returned no tools",
		});
	});

	test("starts the independent Work and discovery probes concurrently", async () => {
		const workStarted = Promise.withResolvers<void>();
		const workBlocked = Promise.withResolvers<void>();
		let discoveryStarted = false;
		const smoke = checkGateway(
			healthyClient({
				async listWork() {
					workStarted.resolve();
					await workBlocked.promise;
					return {
						view: "board",
						data: [{ id: "x" }],
						pagination: { limit: 1, offset: 0, total: 1, hasMore: false },
					};
				},
				async runCode() {
					discoveryStarted = true;
					return [{ callable: WORK_LIST_CALLABLE }];
				},
			}),
			ORG,
		);

		await workStarted.promise;
		try {
			expect(discoveryStarted).toBe(true);
		} finally {
			workBlocked.resolve();
			await smoke;
		}
	});
});

describe("workload credential", () => {
	test("Ship fails with missing gateway variables even when health passes", async () => {
		const options = parseArgs([
			"--health",
			'data:application/json,{"status":"ok"}',
		]);
		const results = await runSmoke(options, {
			SMOKE_MCP_URL: "",
			SMOKE_ORGANIZATION_ID: "",
			SMOKE_PRINCIPAL_ID: PRINCIPAL,
		});
		expect(results).toMatchObject([
			{ ok: true },
			{ name: "workload credential", ok: false, failureClass: "infra" },
		]);
		expect((await runSmoke(options, {})).map(({ ok }) => ok)).toEqual([true]);
	});

	test("requests the Tedix workload audience", async () => {
		let requested = "";
		const assertion = await githubWorkloadAssertion(
			{
				ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test/token?x=1",
				ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
			},
			async (url) => {
				requested = String(url);
				return Response.json({ value: "assertion" });
			},
		);
		expect(assertion).toBe("assertion");
		expect(WORKLOAD_AUDIENCE).toBe(TEDIX_EXTERNAL_AGENT_WORKLOAD_AUDIENCE);
		expect(new URL(requested).searchParams.get("audience")).toBe(
			WORKLOAD_AUDIENCE,
		);
	});

	test("explains a missing id-token permission", async () => {
		await expect(githubWorkloadAssertion({})).rejects.toThrow(
			"id-token: write",
		);
	});

	test.each(["", " \t\n"])(
		"rejects a blank OIDC assertion %j",
		async (value) => {
			await expect(
				githubWorkloadAssertion(
					{
						ACTIONS_ID_TOKEN_REQUEST_URL: "https://oidc.example.test/token",
						ACTIONS_ID_TOKEN_REQUEST_TOKEN: "request-token",
					},
					async () => Response.json({ value }),
				),
			).rejects.toThrow("GitHub OIDC token request failed: HTTP 200");
		},
	);

	test.each(["", " \t\n"])(
		"rejects a blank gateway credential %j",
		async (accessToken) => {
			await expect(
				exchangeWorkloadCredential(
					"assertion",
					sessionExchangeBody({
						organizationId: ORG,
						principalId: PRINCIPAL,
						sessionKey: "github-actions:smoke",
						mcpUrl: MCP_URL,
					}),
					async () =>
						Response.json({ credential: { accessToken } }, { status: 201 }),
				),
			).rejects.toThrow(
				"Workload credential exchange failed: HTTP 201 (no credential)",
			);
		},
	);

	test("exchanges at the gateway origin with a stable session tuple", async () => {
		const body = sessionExchangeBody({
			organizationId: ORG,
			principalId: PRINCIPAL,
			sessionKey: "github-actions:smoke",
			mcpUrl: MCP_URL,
		});
		expect(body.scopes).toEqual([
			"mcp:work.read",
			"mcp:observe.read",
			"mcp:catalog.read",
		]);
		let target = "";
		let authorization = "";
		const token = await exchangeWorkloadCredential(
			"assertion",
			body,
			async (url, init) => {
				target = String(url);
				authorization = new Headers(init?.headers).get("Authorization") ?? "";
				return Response.json(
					{ credential: { accessToken: "gateway-token" } },
					{ status: 201 },
				);
			},
		);
		expect(token).toBe("gateway-token");
		expect(target).toBe(
			"https://example-gateway.example.test/external-agents/session",
		);
		expect(authorization).toBe("Bearer assertion");
	});

	test("reports the rejection code, never the payload", async () => {
		await expect(
			exchangeWorkloadCredential(
				"assertion",
				sessionExchangeBody({
					organizationId: ORG,
					principalId: PRINCIPAL,
					sessionKey: "github-actions:smoke",
					mcpUrl: MCP_URL,
				}),
				async () =>
					Response.json({ code: "principal_not_found" }, { status: 404 }),
			),
		).rejects.toThrow("HTTP 404 (principal_not_found)");
	});
});

describe("failure classification", () => {
	test.each([
		"HTTP 401",
		"HTTP 403",
		"HTTP 429",
		"fetch failed",
		"getaddrinfo ENOTFOUND",
		"TLS certificate error",
		"The operation timed out",
		"ECONNRESET",
		"Request timed out after 500 ms",
		"Unable to connect to example.test:503",
	])("classifies %s as infrastructure", async (detail) => {
		const results = await checkGateway(
			healthyClient({
				listWork: async () => {
					throw new Error(detail);
				},
			}),
			ORG,
		);
		expect(results.find((r) => r.name === "work list")?.failureClass).toBe(
			"infra",
		);
	});
	test.each([
		"HTTP 500",
		"HTTP 502",
		"application error",
		"native catalog unavailable",
		"Expected 401 records, received 400",
		"Schema revision 403 is invalid",
		"Unexpected record 429",
	])("classifies %s as product", async (detail) => {
		const results = await checkGateway(
			healthyClient({
				listWork: async () => {
					throw new Error(detail);
				},
			}),
			ORG,
		);
		expect(results.find((r) => r.name === "work list")?.failureClass).toBe(
			"product",
		);
	});
	test("explicit server statuses still take precedence over transport words", () => {
		expect(failureClass(new Error("HTTP 503: connection failed"))).toBe(
			"product",
		);
		expect(
			failureClass(
				Object.assign(new Error("timeout after 500 ms"), { status: 502 }),
			),
		).toBe("product");
		expect(
			failureClass(Object.assign(new Error("record 401"), { statusCode: 503 })),
		).toBe("product");
		expect(failureClass(new Error("Request failed with status code 429"))).toBe(
			"infra",
		);
		expect(
			failureClass(
				Object.assign(new Error("upstream forbidden"), { status: 503 }),
			),
		).toBe("product");
		expect(failureClass(new Error("HTTP 502: unauthorized upstream"))).toBe(
			"product",
		);
		expect(failureClass(new Error("forbidden"))).toBe("infra");
	});
	test("health SHA mismatch is a product fault and successful checks have no failure class", async () => {
		const url = "https://example.test/health";
		const results = await checkHealth(
			[url],
			async () => Response.json({ status: "ok", deployedSha: "a".repeat(40) }),
			{ [url]: "b".repeat(40) },
		);
		expect(results[0]).toMatchObject({ ok: false, failureClass: "product" });
		expect(
			healthProblem(
				200,
				JSON.stringify({ deployedSha: "a".repeat(40) }),
				"a".repeat(40),
			),
		).toBeNull();
		expect(
			(await checkHealth([url], async () => Response.json({ status: "ok" })))[0]
				?.failureClass,
		).toBeNull();
	});
});

test("credential 401, structured status and nested network causes remain infrastructure", () => {
	expect(
		failureClass(
			new Error(
				"Workload credential exchange failed: HTTP 401 (invalid_token)",
			),
			"workload credential",
		),
	).toBe("infra");
	expect(failureClass({ status: 403 })).toBe("infra");
	expect(
		failureClass(
			new Error("request failed", {
				cause: new Error("getaddrinfo ENOTFOUND"),
			}),
		),
	).toBe("infra");
	expect(
		failureClass(
			new Error("Unable to connect. Is the computer able to access the url?"),
		),
	).toBe("infra");
	expect(
		failureClass(
			new Error("Workload credential exchange failed: HTTP 503"),
			"workload credential",
		),
	).toBe("product");
});

test("per-surface SHA arguments and custom health fields are checked", () => {
	const url = "https://example.test/health",
		sha = "a".repeat(40);
	const options = parseArgs([
		"--health",
		url,
		"--health-sha",
		`${url}=${sha}`,
		"--health-sha-field",
		`${url}=runtimeDeployedSha`,
	]);
	expect(options.expectedShas).toEqual({ [url]: sha });
	expect(options.shaFields).toEqual({ [url]: "runtimeDeployedSha" });
	expect(
		healthProblem(
			200,
			JSON.stringify({ runtimeDeployedSha: sha, deployedSha: "other" }),
			sha,
			"runtimeDeployedSha",
		),
	).toBeNull();
	expect(() => parseArgs(["--health", url, "--health-sha", "bad"])).toThrow(
		"URL=full-sha",
	);
	expect(() =>
		parseArgs(["--health", url, "--health-sha-field", "bad"]),
	).toThrow("URL=field");
});

test.each([
	["--health-sha", "a".repeat(40)],
	["--health-sha-field", "runtimeDeployedSha"],
])("rejects %s for a URL that is not checked", (flag, value) => {
	const url = "https://unchecked.example.test/health";
	for (const checks of [
		["--health", "https://example.test/health"],
		["--mcp-url", MCP_URL, "--organization", ORG],
	]) {
		expect(() => parseArgs([...checks, flag, `${url}=${value}`])).toThrow(
			`${flag} URL is not in --health: ${url}`,
		);
	}
});

test("accepts SHA options before their matching health URL", () => {
	const url = "https://example.test/health";
	const sha = "a".repeat(40);
	const options = parseArgs([
		"--health-sha",
		`${url}=${sha}`,
		"--health-sha-field",
		`${url}=runtimeDeployedSha`,
		"--health",
		url,
	]);
	expect(options.expectedShas).toEqual({ [url]: sha });
	expect(options.shaFields).toEqual({ [url]: "runtimeDeployedSha" });
});
