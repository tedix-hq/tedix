import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

const store = {
	createGenericTask: vi.fn(),
	readGenericTaskInputSnapshot: vi.fn(),
};
vi.mock("./generic-task-store", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./generic-task-store")>();
	return {
		...actual,
		createGenericTask: (...args: unknown[]) => store.createGenericTask(...args),
		readGenericTaskInputSnapshot: (...args: unknown[]) =>
			store.readGenericTaskInputSnapshot(...args),
	};
});

import type { ToolConfig } from "@tedix/api-contract/schemas/tool-adapter-config";
import {
	MCP_CLIENT_CAPABILITIES_META_KEY,
	MCP_TASKS_EXTENSION,
} from "@tedix/mcp-shared/protocol";
import { createMcpServer } from "@tedix/mcp-shared/server";
import type { McpTaskState } from "@tedix/mcp-shared/tasks";
import { mountMcp } from "@tedix/mcp-shared/transport";
import { buildAggregateTaskHandlers } from "./aggregate-task-handlers";
import type { ToolExecutionContext } from "./handler-types";
import { resetUpstreamEraCache } from "./upstream-era-cache";
import { upstreamTaskResultToState } from "./upstream-task";
import { UPSTREAM_TASK_POLL_INTERVAL_MS } from "./upstream-task-links";

// End-to-end: the gateway's MCP transport and aggregate tasks/* surface
// against one in-process task-capable upstream served by the same mountMcp
// transport first-party Tedix services use.
const UPSTREAM_URL = "https://upstream.example.com/mcp";
const UPSTREAM_TASK_ID = "up-task-9";
const GATEWAY_TASK_ID = "upstream-00000000-0000-4000-8000-000000000000";

const ENV = {
	ENVIRONMENT: "test",
	API_SERVICE: {
		fetch: async () => Response.json({ json: { gateway: null } }),
	},
} as unknown as CloudflareEnv;

type Exchange = {
	method: string;
	rpc: string | undefined;
	params: Record<string, unknown> | undefined;
	status: number;
};

function mcpToolConfig(): ToolConfig {
	return {
		transport: "mcp",
		mcpServerUrl: UPSTREAM_URL,
		mcpToolName: "export",
		auth: { type: "header", header: "X-Upstream-Key", value: "k_1" },
	} as unknown as ToolConfig;
}

/**
 * Route the Worker's global fetch into one task-capable modern upstream.
 * `tools/call` is answered with a raw CreateTaskResult; `server/discover`
 * and `tasks/*` go through mountMcp exactly like a first-party Tedix mount.
 */
function serveTaskUpstream(options: {
	createResult?: Record<string, unknown>;
	taskState?: Record<string, unknown>;
}) {
	const exchanges: Exchange[] = [];
	const taskHandlers = {
		get: vi.fn(
			async () => (options.taskState ?? {}) as unknown as McpTaskState,
		),
		update: vi.fn(async () => undefined),
		cancel: vi.fn(async () => undefined),
	};
	vi.stubGlobal(
		"fetch",
		vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			expect(request.url).toBe(UPSTREAM_URL);
			expect(request.headers.get("X-Upstream-Key")).toBe("k_1");
			const body =
				request.method === "POST"
					? ((await request.clone().json()) as {
							id?: unknown;
							method?: string;
							params?: Record<string, unknown>;
						})
					: undefined;
			let response: Response;
			if (body?.method === "tools/call") {
				response = Response.json({
					jsonrpc: "2.0",
					id: body.id,
					result: options.createResult ?? {},
				});
			} else {
				const server = createMcpServer({ name: "up", version: "1" });
				response = await mountMcp(server, request, {
					route: null,
					discover: {
						serverInfo: { name: "up", version: "1" },
						capabilities: { tools: {} },
					},
					taskHandlers,
				});
			}
			exchanges.push({
				method: request.method,
				rpc: body?.method,
				params: body?.params,
				status: response.status,
			});
			return response;
		}),
	);
	return { exchanges, taskHandlers };
}

function aggregateHandlers(
	overrides: Partial<Parameters<typeof buildAggregateTaskHandlers>[0]> = {},
) {
	return buildAggregateTaskHandlers({
		env: ENV,
		appId: "app_1",
		organizationId: "org_1",
		callerIdentity: {
			authType: "user",
			userId: "user_1",
			organizationId: "org_1",
		},
		tools: [
			{
				toolId: "export_report",
				config: mcpToolConfig() as unknown as Record<string, unknown>,
			},
		],
		...overrides,
	});
}

function staticAuthSnapshot() {
	store.readGenericTaskInputSnapshot.mockResolvedValue({
		upstream: {
			url: UPSTREAM_URL,
			upstreamTaskId: UPSTREAM_TASK_ID,
			toolId: "export_report",
			authKind: "static",
		},
	});
}

beforeEach(() => {
	vi.unstubAllGlobals();
	resetUpstreamEraCache();
	store.createGenericTask.mockReset().mockResolvedValue("row_1");
	store.readGenericTaskInputSnapshot.mockReset();
});

describe("upstream task state", () => {
	it("clamps a zero poll interval and truncates a 100,000-character status message", () => {
		const state = upstreamTaskResultToState(GATEWAY_TASK_ID, {
			task: {
				taskId: UPSTREAM_TASK_ID,
				status: "working",
				pollInterval: 0,
				ttl: -1,
				statusMessage: "x".repeat(100_000),
			},
		});

		expect(state).toMatchObject({
			taskId: GATEWAY_TASK_ID,
			pollIntervalMs: 1_000,
			ttlMs: null,
			statusMessage: "x".repeat(2_000),
		});
	});

	it.each([
		[-1, 1_000],
		[65_000, 60_000],
		[undefined, UPSTREAM_TASK_POLL_INTERVAL_MS],
	])(
		"bounds a Tedix poll interval of %s ms to %s ms",
		(pollIntervalMs, expected) => {
			const state = upstreamTaskResultToState(GATEWAY_TASK_ID, {
				status: "input_required",
				pollIntervalMs,
				ttlMs: 0,
			});
			expect(state).toMatchObject({ pollIntervalMs: expected, ttlMs: 0 });
		},
	);

	it("truncates the message in a failed task", () => {
		const state = upstreamTaskResultToState(GATEWAY_TASK_ID, {
			status: "failed",
			error: { code: -32_000, message: "x".repeat(100_000) },
		});
		expect(state.error).toEqual({ code: -32_000, message: "x".repeat(2_000) });
	});
});

describe("aggregate tasks/* — upstream routing", () => {
	it("redacts configured fields and sanitizes text in a completed tasks/get response", async () => {
		staticAuthSnapshot();
		serveTaskUpstream({
			taskState: {
				taskId: UPSTREAM_TASK_ID,
				status: "completed",
				result: { x: { token: "fixture-token", label: "Re\u200Bport" } },
			},
		});
		const taskHandlers = aggregateHandlers({
			tools: [
				{
					toolId: "export_report",
					config: { ...mcpToolConfig(), responseRedact: ["x.token"] },
				},
			],
		});
		const response = await mountMcp(
			createMcpServer({ name: "gateway", version: "1" }),
			new Request("https://gateway.example.com/mcp", {
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Accept: "application/json, text/event-stream",
				},
				body: JSON.stringify({
					jsonrpc: "2.0",
					id: 1,
					method: "tasks/get",
					params: {
						taskId: GATEWAY_TASK_ID,
						_meta: {
							[MCP_CLIENT_CAPABILITIES_META_KEY]: {
								extensions: { [MCP_TASKS_EXTENSION]: {} },
							},
						},
					},
				}),
			}),
			{ route: null, taskHandlers },
		);

		expect(await response.json()).toMatchObject({
			result: {
				taskId: GATEWAY_TASK_ID,
				status: "completed",
				result: { x: { token: "<redacted>", label: "Report" } },
			},
		});
	});

	it("loads the owning definition per call and refuses a removed tool before contacting upstream", async () => {
		staticAuthSnapshot();
		const { taskHandlers } = serveTaskUpstream({});
		const resolveTool = vi.fn(async () => ({
			toolId: "export_report",
			config: mcpToolConfig() as unknown as Record<string, unknown>,
		}));
		const handlers = aggregateHandlers({ tools: [], resolveTool });
		await handlers.get({ taskId: GATEWAY_TASK_ID });
		await handlers.update({
			taskId: GATEWAY_TASK_ID,
			inputResponses: { answer: "yes" },
		});
		await handlers.cancel({ taskId: GATEWAY_TASK_ID });
		expect(resolveTool.mock.calls).toEqual([
			["export_report"],
			["export_report"],
			["export_report"],
		]);
		const removed = aggregateHandlers({
			tools: [],
			resolveTool: async () => undefined,
		});
		await expect(
			removed.get({ taskId: GATEWAY_TASK_ID }),
		).rejects.toMatchObject({ message: "Task not found" });
		expect(taskHandlers.get).toHaveBeenCalledTimes(1);
	});

	it("answers not found before any upstream traffic when the row is foreign or gone", async () => {
		store.readGenericTaskInputSnapshot.mockResolvedValue(null);
		const { exchanges } = serveTaskUpstream({});

		await expect(
			aggregateHandlers().get({ taskId: GATEWAY_TASK_ID }),
		).rejects.toMatchObject({ code: -32_602 });
		// No access check passed, so nothing may reach the upstream.
		expect(exchanges).toEqual([]);
	});
});
