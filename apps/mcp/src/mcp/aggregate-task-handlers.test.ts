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
	buildAggregateTaskHandlers,
	buildSelectedOrganizationTaskHandlers,
} from "./aggregate-task-handlers";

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
			const calls = stubFetch((url) => {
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
			const taskId = "tedi:t:run-1";
			await expect(
				handlers.update({
					taskId,
					inputResponses: { "approval:approval-1": { action: "decline" } },
				}),
			).rejects.toMatchObject({
				code: -32_603,
				message: "The approval was not recorded; try again",
			});
			expect(calls.at(-1)?.url).toMatch(/\/tediApprovals\/resolve$/);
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
		expect(genericStore.updateGenericTaskInput.mock.calls).toEqual([
			[ENV, "generic-owned", "org-2", { answer: "yes" }, "human"],
		]);
		expect(genericStore.cancelGenericTask.mock.calls).toEqual([
			[ENV, "generic-owned", "org-2", "human"],
		]);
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
		expect(genericStore.updateGenericTaskInput).toHaveBeenCalledTimes(1);
		expect(genericStore.cancelGenericTask).toHaveBeenCalledTimes(1);
	});
});
