import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

// In-memory fake of the drizzle slice the workflow uses, keyed by taskId.
type Row = Record<string, unknown>;
const rows: Row[] = [];

function fakeDb() {
	return {
		select(_columns?: Record<string, unknown>) {
			return {
				from() {
					return {
						where(predicate: (r: Row) => boolean) {
							return {
								async limit() {
									return rows.filter(predicate);
								},
							};
						},
					};
				},
			};
		},
		update() {
			return {
				set(patch: Row) {
					return {
						async where(predicate: (r: Row) => boolean) {
							for (const row of rows) {
								if (predicate(row)) Object.assign(row, patch);
							}
						},
					};
				},
			};
		},
	};
}

// drizzle's eq() returns an opaque SQL node; the fake `where` expects a
// predicate, so mock eq()/and() to build column-aware row predicates.
const columnKeys: Record<string, string> = {
	id: "id",
	task_id: "taskId",
	org_id: "orgId",
	status: "status",
	cancel_requested_at: "cancelRequestedAt",
};
vi.mock("drizzle-orm", async (importOriginal) => ({
	...(await importOriginal<typeof import("drizzle-orm")>()),
	eq: (col: unknown, value: unknown) => (r: Row) =>
		r[columnKeys[col as string] ?? (col as string)] === value,
	and:
		(...conditions: Array<(r: Row) => boolean>) =>
		(r: Row) =>
			conditions.every((condition) => condition(r)),
}));
vi.mock("@tedix/db/core-store/scope", () => ({
	coreDb: () => fakeDb(),
	withCoreStore: (_env: unknown, fn: () => unknown) => fn(),
}));
vi.mock("@tedix/db/core-store/client", () => ({
	coreTable: (_db: unknown, table: unknown) => table,
}));
vi.mock("@tedix/db/schema/mcp-tasks", () => ({
	mcpTasks: {
		id: "id",
		taskId: "task_id",
		status: "status",
		cancelRequestedAt: "cancel_requested_at",
		orgId: "org_id",
		toolName: "tool_name",
		inputRequests: "input_requests",
	},
}));
// WorkflowEntrypoint just needs to expose `this.env`; the workflow does not call
// any base methods.
vi.mock("cloudflare:workers", () => ({
	WorkflowEntrypoint: class {
		env: unknown;
		constructor(_ctx: unknown, env: unknown) {
			this.env = env;
		}
	},
}));

import { GenericTasksWorkflow } from "./generic-tasks-workflow";

// `step.do` just runs the closure inline for the test.
const step = {
	async do<T>(_name: string, fn: () => Promise<T>): Promise<T> {
		return fn();
	},
} as never;

function makeWorkflow(fetchImpl: ReturnType<typeof vi.fn>) {
	const env = {
		DB: {} as never,
		API_SERVICE: { fetch: fetchImpl },
	} as unknown as CloudflareEnv;
	return new GenericTasksWorkflow({} as never, env);
}

const okResponse = () => Response.json({ json: { ok: true } });

function seedTask(overrides: Row = {}): string {
	const taskId = `generic-${crypto.randomUUID()}`;
	rows.push({
		id: crypto.randomUUID(),
		taskId,
		status: "working",
		cancelRequestedAt: null,
		orgId: "org-1",
		toolName: "home__run_async_task_canary",
		inputRequests: {
			input: { limit: 5 },
			execConfig: { transport: "rpc", endpoint: "kernelRuntime/readRunSet" },
		},
		...overrides,
	});
	return taskId;
}

function eventFor(
	taskId: string,
	row = rows.find((r) => r.taskId === taskId)!,
) {
	return { payload: { taskId, taskRowId: row.id, orgId: row.orgId } } as never;
}

const restTask = (execConfig: Row) =>
	seedTask({
		inputRequests: {
			execConfig: { transport: "rest", endpoint: "example", ...execConfig },
		},
	});

// Members-listMembers RPC envelope for the dispatch-time authority re-check.
function membersResponse(activeUserIds: string[]): Response {
	return Response.json({
		json: {
			data: activeUserIds.map((id) => ({
				descopeUserId: id,
				status: "active",
			})),
			pagination: { limit: 100, offset: 0, total: activeUserIds.length },
		},
	});
}

beforeEach(() => {
	rows.length = 0;
});

describe("GenericTasksWorkflow", () => {
	it("saves a REST dispatch timeout as a failed task with the timeout message", async () => {
		const fetchImpl = vi
			.fn()
			.mockRejectedValue(
				new DOMException("The operation timed out.", "TimeoutError"),
			);
		const taskId = restTask({});

		await makeWorkflow(fetchImpl).run(eventFor(taskId), step);

		expect(rows[0]).toMatchObject({
			status: "failed",
			error: { message: "Tool dispatch timed out after 60000ms." },
		});
	});

	it("fails a REST result whose UTF-8 size exceeds the limit only after encoding", async () => {
		const fetchImpl = vi.fn(async () =>
			Response.json({ value: "é".repeat(150_000) }),
		);
		const taskId = restTask({ method: "GET" });

		await makeWorkflow(fetchImpl).run(eventFor(taskId), step);

		expect(rows[0]).toMatchObject({
			status: "failed",
			error: {
				code: -32_603,
				message: expect.stringContaining("result too large"),
			},
		});
		expect(rows[0]!.result).toBeUndefined();
	});

	it("measures the REST result after applying the response path", async () => {
		const fetchImpl = vi.fn(async () =>
			Response.json({ selected: { ok: true }, ignored: "x".repeat(600_000) }),
		);
		const taskId = restTask({ responsePath: "selected" });

		await makeWorkflow(fetchImpl).run(eventFor(taskId), step);

		expect(rows[0]).toMatchObject({
			status: "completed",
			result: {
				content: [{ type: "text", text: '{"ok":true}' }],
				structuredContent: { ok: true },
			},
		});
	});

	it("lets a cancel that lands mid-execution win over a late completion", async () => {
		const fetchImpl = vi.fn(async () => {
			rows[0]!.cancelRequestedAt = new Date().toISOString();
			return okResponse();
		});
		const taskId = seedTask();

		await makeWorkflow(fetchImpl).run(eventFor(taskId), step);

		expect(rows[0]!.status).toBe("cancelled");
	});

	it("binds a repeated handle to the pinned row id, leaving the foreign row untouched", async () => {
		// Live D1 allows repeated task_ids across orgs. A row-bound run must
		// dispatch under its own row's org and terminate only that row.
		const fetchImpl = vi.fn(async (_request: Request) => okResponse());
		const taskId = seedTask();
		seedTask({ taskId, orgId: "org-2" });

		await makeWorkflow(fetchImpl).run(eventFor(taskId, rows[0]), step);

		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const request = fetchImpl.mock.calls[0]![0] as Request;
		expect(request.headers.get("X-Tedix-Org-Id")).toBe("org-1");
		expect(rows.map((r) => r.status)).toEqual(["completed", "working"]);
	});

	it("fails closed without dispatching when the membership re-check denies the acting user", async () => {
		const fetchImpl = vi.fn(async (request: Request) =>
			request.url.includes("/members/listMembers")
				? membersResponse(["some-other-user"])
				: okResponse(),
		);
		const taskId = seedTask({
			inputRequests: {
				input: { limit: 5 },
				execConfig: { transport: "rpc", endpoint: "kernelRuntime/readRunSet" },
				caller: {
					authType: "oauth",
					userId: "revoked-user",
					organizationId: "org-1",
				},
			},
		});

		await makeWorkflow(fetchImpl).run(eventFor(taskId), step);

		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(rows[0]).toMatchObject({
			status: "failed",
			error: {
				code: -32_603,
				message: expect.stringContaining("could not be re-confirmed"),
			},
		});
	});

	it("does not dispatch again when the terminal write retries", async () => {
		const runSet = { conversationId: "conversation-example", runs: [] };
		const fetchImpl = vi.fn(async () => Response.json({ json: { runSet } }));
		const taskId = seedTask();
		const wf = makeWorkflow(fetchImpl);

		// Cloudflare memoizes completed steps and retries only the failing one.
		// `write-terminal` fails once after running, so the retry must reuse the
		// memoized `dispatch` result instead of re-dispatching the side effect.
		const memo = new Map<string, unknown>();
		let writeTerminalFailed = false;
		const retryingStep = {
			async do<T>(name: string, fn: () => Promise<T>): Promise<T> {
				if (memo.has(name)) return memo.get(name) as T;
				const result = await fn();
				if (name === "write-terminal" && !writeTerminalFailed) {
					writeTerminalFailed = true;
					throw new Error("simulated terminal-write failure");
				}
				memo.set(name, result);
				return result;
			},
		} as never;

		await expect(wf.run(eventFor(taskId), retryingStep)).rejects.toThrow(
			"simulated terminal-write failure",
		);
		await wf.run(eventFor(taskId), retryingStep);

		expect(fetchImpl).toHaveBeenCalledTimes(1);
		expect(rows[0]).toMatchObject({
			status: "completed",
			result: { structuredContent: { runSet } },
		});
	});
});
