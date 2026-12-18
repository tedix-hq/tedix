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

function requestFromCall(call: unknown[]): Request {
	return call[0] as Request;
}

function isMembersCall(call: unknown[]): boolean {
	return requestFromCall(call).url.includes("/members/listMembers");
}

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
			execConfig: {
				transport: "rpc",
				endpoint: "kernelRuntime/readRunSet",
				responsePath: "json",
			},
		},
		...overrides,
	});
	return taskId;
}

function payloadFor(taskId: string) {
	const row = rows.find((r) => r.taskId === taskId)!;
	return { taskId, taskRowId: row.id, orgId: row.orgId };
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
		const taskId = seedTask({
			inputRequests: {
				input: {},
				execConfig: { transport: "rest", endpoint: "example" },
			},
		});

		await makeWorkflow(fetchImpl).run(
			{ payload: payloadFor(taskId) } as never,
			step,
		);

		expect(rows.find((row) => row.taskId === taskId)).toMatchObject({
			status: "failed",
			error: { message: "Tool dispatch timed out after 60000ms." },
		});
	});

	it.each([
		["3 MB JSON body", "x".repeat(3_000_000)],
		[
			"multibyte JSON body that only exceeds the limit in the result",
			"é".repeat(150_000),
		],
	])("writes a terminal size error for a %s", async (_name, value) => {
		const fetchImpl = vi.fn(async () => Response.json({ value }));
		const taskId = seedTask({
			inputRequests: {
				execConfig: { transport: "rest", endpoint: "example", method: "GET" },
			},
		});
		const workflow = makeWorkflow(fetchImpl);
		const event = { payload: payloadFor(taskId) } as never;
		await workflow.run(event, step);
		await workflow.run(event, step);

		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const row = rows.find((r) => r.taskId === taskId)!;
		expect(row.status).toBe("failed");
		expect(row.error).toMatchObject({
			code: -32_603,
			message: expect.stringContaining("result too large"),
		});
		expect(row.result).toBeUndefined();
	});

	it("measures the REST result after applying the response path", async () => {
		const fetchImpl = vi.fn(async () =>
			Response.json({ selected: { ok: true }, ignored: "x".repeat(600_000) }),
		);
		const taskId = seedTask({
			inputRequests: {
				execConfig: {
					transport: "rest",
					endpoint: "example",
					responsePath: "selected",
				},
			},
		});
		await makeWorkflow(fetchImpl).run(
			{ payload: payloadFor(taskId) } as never,
			step,
		);

		const row = rows.find((r) => r.taskId === taskId)!;
		expect(row.status).toBe("completed");
		expect(row.result).toEqual({
			content: [{ type: "text", text: '{"ok":true}' }],
			structuredContent: { ok: true },
		});
	});

	it("lets a cancel that lands mid-execution win over a late completion", async () => {
		const fetchImpl = vi.fn(async () => {
			// Simulate the cancel landing while the dispatch is in flight.
			const row = rows[0]!;
			row.cancelRequestedAt = new Date().toISOString();
			return new Response(JSON.stringify({ json: { ok: true } }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		});
		const taskId = seedTask();
		await makeWorkflow(fetchImpl).run(
			{ payload: payloadFor(taskId) } as never,
			step,
		);

		const row = rows.find((r) => r.taskId === taskId)!;
		expect(row.status).toBe("cancelled");
	});

	it("binds a repeated handle to the pinned row id, leaving the foreign row untouched", async () => {
		// Live D1 allows repeated task_ids across orgs. A row-bound run must
		// dispatch under its own row's org and terminate only that row.
		const fetchImpl = vi.fn(
			async () =>
				new Response(JSON.stringify({ json: { ok: true } }), {
					status: 200,
					headers: { "content-type": "application/json" },
				}),
		);
		const taskId = `generic-${crypto.randomUUID()}`;
		const boundRowId = crypto.randomUUID();
		for (const [id, orgId] of [
			[boundRowId, "org-1"],
			[crypto.randomUUID(), "org-2"],
		] as const) {
			rows.push({
				id,
				taskId,
				status: "working",
				cancelRequestedAt: null,
				orgId,
				toolName: "home__run_async_task_canary",
				inputRequests: {
					input: {},
					execConfig: {
						transport: "rpc",
						endpoint: "kernelRuntime/readRunSet",
					},
				},
			});
		}
		await makeWorkflow(fetchImpl).run(
			{ payload: { taskId, taskRowId: boundRowId, orgId: "org-1" } } as never,
			step,
		);
		expect(fetchImpl).toHaveBeenCalledTimes(1);
		const request = requestFromCall(fetchImpl.mock.calls[0] as unknown[]);
		expect(request.headers.get("X-Tedix-Org-Id")).toBe("org-1");
		expect(rows.find((r) => r.id === boundRowId)?.status).toBe("completed");
		expect(rows.find((r) => r.orgId === "org-2")?.status).toBe("working");
	});
});

// ── Members-listMembers responder for the dispatch-time authority re-check.
// Returns the RPC envelope `{ json: { data: [...] } }` shape apps/api emits.
function membersResponse(activeUserIds: string[]): Response {
	return new Response(
		JSON.stringify({
			json: {
				data: activeUserIds.map((id) => ({
					descopeUserId: id,
					status: "active",
				})),
				pagination: { limit: 100, offset: 0, total: activeUserIds.length },
			},
		}),
		{ status: 200, headers: { "content-type": "application/json" } },
	);
}

describe("GenericTasksWorkflow caller-auth replay", () => {
	it("fails closed when the dispatch-time membership re-check denies the acting user (no dispatch)", async () => {
		const fetchImpl = vi.fn(async (request: Request) =>
			request.url.includes("/members/listMembers")
				? // The acting user is NOT in the active member set → revoked.
					membersResponse(["some-other-user"])
				: new Response(JSON.stringify({ json: { ok: true } }), {
						status: 200,
						headers: { "content-type": "application/json" },
					}),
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
		await makeWorkflow(fetchImpl).run(
			{ payload: payloadFor(taskId) } as never,
			step,
		);

		// Only the membership check fired; the tool dispatch did not.
		const dispatchCall = fetchImpl.mock.calls.find(
			(c) => !isMembersCall(c as unknown[]),
		);
		expect(dispatchCall).toBeUndefined();
		const row = rows.find((r) => r.taskId === taskId)!;
		expect(row.status).toBe("failed");
		expect((row.error as { code: number }).code).toBe(-32_603);
		expect((row.error as { message: string }).message).toContain(
			"could not be re-confirmed",
		);
	});
});

describe("GenericTasksWorkflow dispatch step-split / idempotency", () => {
	it("does NOT re-dispatch on a re-run after a prior successful dispatch (terminal short-circuit)", async () => {
		let dispatches = 0;
		const fetchImpl = vi.fn(async (request: Request) => {
			if (request.url.includes("/members/listMembers")) {
				return membersResponse(["user-uuid"]);
			}
			dispatches += 1;
			return new Response(JSON.stringify({ json: { runs: [{ id: "r1" }] } }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		});
		const taskId = seedTask({
			inputRequests: {
				input: { limit: 5 },
				execConfig: {
					transport: "rpc",
					endpoint: "kernelRuntime/readRunSet",
					responsePath: "json",
				},
				caller: {
					authType: "oauth",
					userId: "user-uuid",
					organizationId: "org-1",
				},
			},
		});
		const wf = makeWorkflow(fetchImpl);

		// Cloudflare Workflow step semantics: a COMPLETED step's result is
		// memoized and never re-run; only a still-failing step is retried. This
		// harness models that — `write-terminal` throws on its first attempt and is
		// retried, while `dispatch` (already completed + memoized) is not re-run.
		// The pre-split code shared dispatch+terminal in one step, so this retry
		// would have re-dispatched the side effect (double-dispatch). The split
		// makes the retry touch only the terminal write.
		const memo = new Map<string, unknown>();
		let writeTerminalAttempts = 0;
		const retryingStep = {
			async do<T>(name: string, fn: () => Promise<T>): Promise<T> {
				if (memo.has(name)) return memo.get(name) as T;
				if (name === "write-terminal") {
					writeTerminalAttempts += 1;
					if (writeTerminalAttempts === 1) {
						// First terminal-write attempt fails after dispatch already
						// completed; the framework retries the step.
						try {
							await fn();
						} catch {
							/* ignore */
						}
						throw new Error("simulated terminal-write failure (retry)");
					}
				}
				const result = await fn();
				memo.set(name, result);
				return result;
			},
		} as never;

		// First attempt: dispatch completes, terminal-write throws → step retried.
		await expect(
			wf.run({ payload: payloadFor(taskId) } as never, retryingStep),
		).rejects.toThrow("simulated terminal-write failure");
		expect(dispatches).toBe(1);

		// Retry the run: `dispatch` is memoized (not re-run), only `write-terminal`
		// re-executes — so the side effect is not dispatched a second time.
		await wf.run({ payload: payloadFor(taskId) } as never, retryingStep);
		expect(dispatches).toBe(1);
		const afterRetry = rows.find((r) => r.taskId === taskId)!;
		expect(afterRetry.status).toBe("completed");
		expect(afterRetry.result).toMatchObject({
			structuredContent: { runs: [{ id: "r1" }] },
		});
	});
});
