import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import { describe, expect, it, vi } from "vite-plus/test";
import { ToolHandler } from "./handler";
import type { ToolExecutionContext } from "./handler-types";
import {
	readWorkflowReturnedReferences,
	recordWorkflowReturnedReferences,
} from "./workflow-returned-references";

it("renders a successful result without data as null text", () => {
	const ctx = {
		config: { transport: "code" },
	} as ToolExecutionContext<ToolConfig>;
	const result = { data: undefined, status: 200 };

	expect(new ToolHandler().buildTextContent(result, ctx)).toBe("null");
});

describe("public-egress secret scanning", () => {
	const context = (mode: "block" | "warn") => {
		const catalogTransport = vi.fn(async () => ({ results: [] }));
		const resolveSecretEgressPolicy = vi.fn(async () => ({ mode }));
		const ctx = {
			apiClient: {
				mcpGovernance: { resolveSecretEgressPolicy },
			},
			publicEgress: true,
			appId: "app",
			app: {
				id: "app",
				slug: "tickets",
				name: "Tickets",
				domain: null,
				organizationId: "org",
			},
			appCapabilities: {},
			env: { ENVIRONMENT: "test" },
			config: { transport: "catalog", endpoint: "catalog/search" },
			catalogTransport,
			toolId: "create_public_ticket",
			requestId: "request",
		} as unknown as ToolExecutionContext<ToolConfig>;
		return { catalogTransport, ctx, resolveSecretEgressPolicy };
	};

	it("blocks a nested token and names only the matched pattern", async () => {
		const { catalogTransport, ctx } = context("block");
		const token = ["ghp", "0123456789abcdefghij0123"].join("_");
		const result = await new ToolHandler().execute(
			{ payload: { body: `ticket text ${token}` } },
			ctx,
		);
		expect(result).toMatchObject({
			status: 403,
			data: { code: "SECRET_EGRESS_DENIED", retryable: false },
		});
		expect((result.data as { error: string }).error).toContain(
			'"catalog" transport',
		);
		expect(JSON.stringify(result)).toContain("GitHub token");
		expect(JSON.stringify(result)).not.toContain(token);
		expect(ctx.secretEgressDecision).toMatchObject({
			gate: "secret_egress",
			gateDecision: "deny",
			secretPattern: "GitHub token",
		});
		expect(catalogTransport).not.toHaveBeenCalled();
	});

	it("logs one warning and blocks the call when the policy read fails", async () => {
		const { catalogTransport, ctx, resolveSecretEgressPolicy } =
			context("warn");
		resolveSecretEgressPolicy.mockRejectedValueOnce(
			new Error("Policy unavailable"),
		);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const token = ["ghp", "0123456789abcdefghij0123"].join("_");
		try {
			const result = await new ToolHandler().execute({ body: token }, ctx);

			expect(result).toMatchObject({
				status: 403,
				data: { code: "SECRET_EGRESS_DENIED" },
			});
			expect(catalogTransport).not.toHaveBeenCalled();
			expect(warn).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({
					event: "secret_egress.policy_read_failed",
					organizationId: "org",
					exception: expect.objectContaining({
						type: "Error",
						message: "Policy unavailable",
					}),
				}),
			);
			expect(JSON.stringify(warn.mock.calls)).not.toContain(token);
		} finally {
			warn.mockRestore();
		}
	});

	it("scans a third-party transport even when the tool is not flagged publicEgress", async () => {
		const { ctx } = context("block");
		(ctx as { publicEgress?: boolean }).publicEgress = false;
		(ctx as { config: ToolConfig }).config = {
			transport: "mcp",
			endpoint: "search_repositories",
		} as unknown as ToolConfig;
		const token = ["ghp", "0123456789abcdefghij0123"].join("_");
		const result = await new ToolHandler().execute(
			{ query: `tedix ${token}` },
			ctx,
		);
		expect(result).toMatchObject({
			status: 403,
			data: { code: "SECRET_EGRESS_DENIED" },
		});
		expect((result.data as { error: string }).error).toContain(
			'"mcp" transport',
		);
	});
});

describe("workflow returned-reference storage budget", () => {
	it("caps writes and parallel head checks, and ignores failed lookups", async () => {
		const values = Array.from(
			{ length: 40 },
			(_, index) => `a8f3k29dj4h5l6m7n8b9v0c1x2z3q4w5e6r7t8y9${index}`,
		);
		const stored = new Set<string>();
		const put = vi.fn(async (key: string) => {
			stored.add(key);
		});
		const { promise: releaseHeads, resolve } = Promise.withResolvers<void>();
		const head = vi.fn(async (key: string) => {
			await releaseHeads;
			return stored.has(key) ? {} : null;
		});
		head.mockRejectedValueOnce(new Error("storage unavailable"));
		const ctx = {
			app: { id: "app", organizationId: "org" },
			config: { transport: "catalog" },
			callerIdentity: {
				tediId: "tedi",
				skillRunId: "run",
				workflowCallId: "call",
				workflowExecutionEpoch: 0,
			},
			env: { AGGREGATE_CACHE: { head, put } },
		} as unknown as ToolExecutionContext<ToolConfig>;

		await recordWorkflowReturnedReferences(values, ctx);
		expect(put).toHaveBeenCalledTimes(32);

		const lookup = readWorkflowReturnedReferences(values, ctx);
		try {
			await vi.waitFor(() => expect(head).toHaveBeenCalledTimes(32));
		} finally {
			resolve();
		}
		const returned = await lookup;
		expect(returned?.size).toBe(31);
		expect(returned?.has(values[32]!)).toBe(false);
	});
});

describe("broken tool configuration", () => {
	const run = (config: Record<string, unknown>, extra = {}) =>
		new ToolHandler().execute({ query: 1 }, {
			appId: "app",
			env: { ENVIRONMENT: "test" },
			config,
			toolId: "tool",
			requestId: "request",
			...extra,
		} as unknown as ToolExecutionContext<ToolConfig>);

	it.each([
		[{ transport: "projection", endpoint: "hooks/readTurnContext" }],
		[{ transport: "catalog", endpoint: "catalog/search" }],
		[{ transport: "rpc" }],
	])("reports %j as a server error the caller cannot retry", async (config) => {
		expect(await run(config)).toMatchObject({
			status: 500,
			data: { code: "TOOL_CONFIG_INVALID", retryable: false },
		});
	});

	it("keeps invalid arguments a caller error", async () => {
		const result = await run(
			{ transport: "catalog", endpoint: "catalog/search" },
			{ catalogTransport: vi.fn() },
		);
		expect(result).toMatchObject({
			status: 400,
			data: { error: "Invalid catalog arguments" },
		});
	});
});

describe("REST path parameters", () => {
	it.each([
		["items/{id}", ".."],
		["items/:id", "."],
		["items/{id}", ""],
		["items/{+id}", "folder/../name"],
		["items/{+id}", "folder/./name"],
		["items/{+id}", "folder//name"],
	])(
		"rejects %s with value %j before calling the API",
		async (endpoint, id) => {
			const fetch = vi.fn(async () => Response.json({ ok: true }));
			const result = await new ToolHandler().execute({ id }, {
				appId: "app",
				env: { ENVIRONMENT: "test", API_SERVICE: { fetch } },
				config: { transport: "rest", endpoint, method: "GET" },
				toolId: "get_item",
				requestId: "request",
			} as unknown as ToolExecutionContext<ToolConfig>);

			expect(result).toEqual({
				status: 400,
				data: { error: "Invalid REST path parameter" },
			});
			expect(fetch).not.toHaveBeenCalled();
		},
	);
});

describe("internal transport failures", () => {
	const run = (fetch: () => Promise<Response>) =>
		new ToolHandler().execute({}, {
			appId: "app",
			env: { ENVIRONMENT: "test", API_SERVICE: { fetch } },
			config: { transport: "rest", endpoint: "things", method: "GET" },
			toolId: "list_things",
			requestId: "request",
			traceId: "trace",
		} as unknown as ToolExecutionContext<ToolConfig>);

	it("returns a retryable 502 when callApiRpc throws a non-timeout error", async () => {
		const result = await new ToolHandler().execute({}, {
			appId: "app",
			env: {
				ENVIRONMENT: "test",
				API_SERVICE: {
					fetch: async () => {
						throw new Error("connection reset by peer");
					},
				},
			},
			config: { transport: "rpc", endpoint: "things/list" },
			toolId: "list_things",
			requestId: "request",
		} as unknown as ToolExecutionContext<ToolConfig>);
		expect(result).toEqual({
			status: 502,
			data: { error: "Tedix API unreachable; retry", retryable: true },
		});
	});

	it("hides parser text when a JSON response body is broken", async () => {
		const result = await run(
			async () =>
				new Response("<html>secret-body", {
					headers: { "content-type": "application/json" },
				}),
		);
		expect(result).toEqual({
			status: 502,
			data: { error: "Tedix API unreachable; retry", retryable: true },
		});
	});

	it("names a stable message for a thrown non-Error", async () => {
		const result = await run(async () => {
			throw "boom secret";
		});
		expect(result).toEqual({
			status: 502,
			data: { error: "Tedix API unreachable; retry", retryable: true },
		});
	});

	it.each([
		["timeout", new Error("request timed out"), 408],
		["unavailable", new SyntaxError("Unexpected token <"), 502],
	])("logs a content-free %s line", async (outcome, error, status) => {
		const spies = (["log", "info", "warn", "error"] as const).map((m) =>
			vi.spyOn(console, m).mockImplementation(() => undefined),
		);
		try {
			const result = await run(async () => {
				throw error;
			});
			expect(result).toMatchObject({ status });
			const entry = spies
				.flatMap((s) => s.mock.calls)
				.map((c) => c[0] as Record<string, unknown>)
				.find((e) => e?.event === "handler.rpc_transport_failed");
			expect(entry).toMatchObject({
				appId: "app",
				toolName: "list_things",
				traceId: "trace",
				outcome,
				endpoint: "things",
				durationMs: expect.any(Number),
				timeoutMs: expect.any(Number),
			});
			expect(JSON.stringify(entry)).not.toMatch(/Unexpected token|timed out/);
		} finally {
			spies.forEach((s) => s.mockRestore());
		}
	});
});
