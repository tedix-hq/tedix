import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const genericStore = {
	getGenericTaskState: vi.fn(),
	cancelGenericTask: vi.fn(),
	updateGenericTaskInput: vi.fn(),
};
vi.mock("./generic-task-store", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./generic-task-store")>();
	return {
		...actual,
		getGenericTaskState: (...args: unknown[]) =>
			genericStore.getGenericTaskState(...args),
		cancelGenericTask: (...args: unknown[]) =>
			genericStore.cancelGenericTask(...args),
		updateGenericTaskInput: (...args: unknown[]) =>
			genericStore.updateGenericTaskInput(...args),
	};
});

import {
	bindModernMcpRequest,
	MCP_TASKS_EXTENSION,
} from "@tedix/mcp-shared/protocol";
import { createMcpServer } from "@tedix/mcp-shared/server";
import { mountMcp } from "@tedix/mcp-shared/transport";
import { buildAggregateTaskHandlers } from "./aggregate-task-handlers";
import { buildSelectedOrganizationTaskHandlers } from "./selected-organization-task-handlers";
import {
	reassertTrustedWorkflowTediTaskId,
	WORKFLOW_TEDI_TASK_ID_HEADER,
} from "./workflow-tedi-task-id";

it("restores only a valid, bounded task receipt from the workflow service", () => {
	const taskId = "tedi:tedi-id:agent:main:run-id";
	const headers = new Headers({ [WORKFLOW_TEDI_TASK_ID_HEADER]: taskId });

	reassertTrustedWorkflowTediTaskId(headers, taskId, "oauth");
	expect(headers.has(WORKFLOW_TEDI_TASK_ID_HEADER)).toBe(false);

	reassertTrustedWorkflowTediTaskId(headers, taskId, "service-binding");
	expect(headers.get(WORKFLOW_TEDI_TASK_ID_HEADER)).toBe(taskId);

	reassertTrustedWorkflowTediTaskId(
		headers,
		"tedi:tedi-id:",
		"service-binding",
	);
	expect(headers.has(WORKFLOW_TEDI_TASK_ID_HEADER)).toBe(false);

	reassertTrustedWorkflowTediTaskId(
		headers,
		taskId.padEnd(513, "x"),
		"service-binding",
	);
	expect(headers.has(WORKFLOW_TEDI_TASK_ID_HEADER)).toBe(false);
});

const ENV = {
	API_URL: "https://api.test",
	API_SERVICE: {
		fetch: async (request: Request) =>
			globalThis.fetch(request.url, {
				method: request.method,
				headers: request.headers,
				body: await request.text(),
			}),
	},
	DB: {} as unknown,
} as unknown as CloudflareEnv;

function jsonResponse(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "Content-Type": "application/json" },
	});
}

afterEach(() => vi.unstubAllGlobals());

function stubFetch(
	handler: (
		url: string,
		body: Record<string, unknown>,
		headers: Headers,
	) => Response,
) {
	const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: unknown, init: RequestInit) => {
			const body = JSON.parse(String(init.body)).json as Record<
				string,
				unknown
			>;
			calls.push({ url: String(url), body });
			return handler(String(url), body, new Headers(init.headers));
		}),
	);
	return calls;
}

it("returns a safe client error from tasks/get when the Home runtime denies access", async () => {
	const taskId = "home-run-1";
	const upstreamMessage = "Private runtime error details";
	const calls = stubFetch(() =>
		jsonResponse({ json: { message: upstreamMessage } }, 403),
	);
	const serverInfo = { name: "test", version: "1" };
	const method = "tasks/get";
	const { headers, params } = bindModernMcpRequest(
		method,
		{ taskId },
		{
			clientName: "test",
			clientCapabilities: { extensions: { [MCP_TASKS_EXTENSION]: {} } },
		},
	);
	const response = await mountMcp(
		createMcpServer(serverInfo),
		new Request("https://mcp.test/mcp", {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Accept: "application/json, text/event-stream",
				...headers,
			},
			body: JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method,
				params,
			}),
		}),
		{
			route: null,
			discover: { serverInfo, capabilities: { tools: {} } },
			taskHandlers: buildAggregateTaskHandlers({
				env: ENV,
				organizationId: "org-1",
			}),
		},
	);
	expect(calls.map((call) => call.url)).toEqual([
		"https://api/rpc/kernelRuntime/readRun",
	]);
	const body = await response.text();
	expect(body).not.toContain(upstreamMessage);
	expect(JSON.parse(body)).toMatchObject({ id: 1, error: { code: -32_600 } });
});

it("returns a partial delegated Home result as a settled MCP task", async () => {
	stubFetch(() =>
		jsonResponse({
			json: {
				run: {
					id: "home-partial",
					status: "partial",
					delegatedTediId: "tedi-research",
					childRunId: "child-partial",
					createdAt: "2026-12-26T22:15:51.000Z",
					metadata: {
						childRunStatus: "partial",
						childRunPreview: "Found the missing inputs.",
					},
				},
			},
		}),
	);
	const handlers = buildAggregateTaskHandlers({
		env: ENV,
		organizationId: "org-1",
	});
	expect(await handlers.get({ taskId: "home-partial" })).toMatchObject({
		status: "completed",
		result: {
			runStatus: "partial",
			assistantText: "Found the missing inputs.",
		},
	});
});

describe("aggregate task handlers — tedi-run routing", () => {
	it("does not delegate tedi read authority to an external agent without it", async () => {
		stubFetch((_url, _body, headers) => {
			expect(headers.has("X-Tedix-Tedi-Scopes")).toBe(false);
			expect(headers.has("X-Forwarded-Authorization")).toBe(false);
			return jsonResponse({ json: {} }, 403);
		});
		const handlers = buildAggregateTaskHandlers({
			env: ENV,
			organizationId: "org-1",
			callerIdentity: { authType: "external_agent", scopes: ["mcp:apps.read"] },
			bearerToken: "caller-token",
		});
		await expect(
			handlers.get({ taskId: "tedi:t:run-1" }),
		).rejects.toMatchObject({
			code: -32_603,
			message: "cognitive runtime listEvents failed with status 403",
		});
	});

	it.each([
		[
			"an upstream 503",
			() => jsonResponse({ message: "Internal API details" }, 503),
		],
		[
			"a transport exception",
			() => {
				throw new Error("Internal transport details");
			},
		],
	] as const)(
		"returns a safe retryable approval error after %s",
		async (_label, failApproval) => {
			stubFetch((url) => {
				if (url.endsWith("/cognitiveRuntime/listEvents")) {
					return jsonResponse({
						json: {
							events: [
								{ kind: "approval.requested", approvalRequestId: "approval-1" },
							],
						},
					});
				}
				return failApproval();
			});
			const handlers = buildAggregateTaskHandlers({
				env: ENV,
				organizationId: "org-1",
				callerIdentity: {
					authType: "oauth",
					userId: "human",
					scopes: ["mcp:tedis.write"],
				},
				bearerToken: "caller-token",
			});
			await expect(
				handlers.update({
					taskId: "tedi:t:run-1",
					inputResponses: { "approval:approval-1": { action: "decline" } },
				}),
			).rejects.toMatchObject({
				code: -32_603,
				message: "The approval was not recorded; try again",
			});
		},
	);
});

describe("aggregate task handlers — generic-<uuid> routing", () => {
	afterEach(() => {
		genericStore.getGenericTaskState.mockReset();
		genericStore.cancelGenericTask.mockReset();
		genericStore.updateGenericTaskInput.mockReset();
	});
	it("finds a task in the selected orgs and mutates only its owner; refuses foreign ids and read failures", async () => {
		const { McpTaskError } = await import("@tedix/mcp-shared/tasks");
		genericStore.getGenericTaskState.mockImplementation(
			async (_env, taskId, orgId) => {
				if (taskId === "generic-denied")
					throw new McpTaskError(-32_603, "Access denied");
				if (orgId !== "org-2" || taskId !== "generic-owned")
					throw McpTaskError.notFound(taskId);
				return { taskId, status: "working" };
			},
		);
		const handlers = buildSelectedOrganizationTaskHandlers(
			["org-1", "org-2"].map((organizationId) =>
				buildAggregateTaskHandlers({
					env: ENV,
					organizationId,
					callerIdentity: {
						authType: "oauth",
						userId: "human",
						organizationId,
					},
				}),
			),
		);
		await expect(
			handlers.get({ taskId: "generic-owned" }),
		).resolves.toMatchObject({ status: "working" });
		await handlers.update({
			taskId: "generic-owned",
			inputResponses: { answer: "yes" },
		});
		await handlers.cancel({ taskId: "generic-owned" });
		for (const taskId of ["generic-foreign", "generic-denied"]) {
			await expect(handlers.get({ taskId })).rejects.toBeInstanceOf(
				McpTaskError,
			);
			await expect(
				handlers.update({ taskId, inputResponses: {} }),
			).rejects.toBeInstanceOf(McpTaskError);
			await expect(handlers.cancel({ taskId })).rejects.toBeInstanceOf(
				McpTaskError,
			);
		}
		expect(genericStore.updateGenericTaskInput.mock.calls).toEqual([
			[ENV, "generic-owned", "org-2", { answer: "yes" }, "human"],
		]);
		expect(genericStore.cancelGenericTask.mock.calls).toEqual([
			[ENV, "generic-owned", "org-2", "human"],
		]);
	});
});
