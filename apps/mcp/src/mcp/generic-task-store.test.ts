import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

// In-memory fake of the slice of the drizzle client the store uses.
// Keyed by taskId so we can assert the row transitions.
type Row = Record<string, unknown>;
const rows: Row[] = [];

function fakeDb() {
	return {
		insert() {
			return {
				values(row: Row) {
					const exec = async (ignoreConflict: boolean) => {
						if (
							ignoreConflict &&
							rows.some((existing) => existing.id === row.id)
						)
							return;
						rows.push({ ...row });
					};
					return {
						onConflictDoNothing: () => exec(true),
						then: (
							onFulfilled?: (value: void) => unknown,
							onRejected?: (error: unknown) => unknown,
						) => exec(false).then(onFulfilled, onRejected),
					};
				},
			};
		},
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

// drizzle's eq() returns an opaque SQL node; our fake `where` expects a
// predicate, so we mock eq()/and() to build column-aware row predicates.
const columnKeys: Record<string, string> = {
	id: "id",
	task_id: "taskId",
	org_id: "orgId",
	subject_user_id: "subjectUserId",
	cancel_requested_at: "cancelRequestedAt",
	status: "status",
};
vi.mock("drizzle-orm", () => ({
	eq: (col: unknown, value: unknown) => (r: Row) =>
		r[columnKeys[col as string] ?? (col as string)] === value,
	and:
		(...conditions: Array<(r: Row) => boolean>) =>
		(r: Row) =>
			conditions.every((condition) => condition(r)),
}));

vi.mock("@tedix/db/client", () => ({
	createDbSession: () => ({ db: fakeDb() }),
}));
vi.mock("@tedix/db/core-store/scope", () => ({
	coreDb: () => fakeDb(),
	isD1CoreStore: () => true,
}));
vi.mock("@tedix/db/core-store/client", () => ({
	coreTable: (_db: unknown, table: unknown) => table,
}));

vi.mock("@tedix/db/schema/mcp-tasks", () => ({
	mcpTasks: {
		id: "id",
		taskId: "task_id",
		orgId: "org_id",
		subjectUserId: "subject_user_id",
		status: "status",
		cancelRequestedAt: "cancel_requested_at",
	},
}));

import {
	cancelGenericTask,
	createGenericTask,
	getGenericTaskState,
	isGenericTaskId,
	newGenericTaskId,
	updateGenericTaskInput,
} from "./generic-task-store";

const ENV = { DB: {} as D1Database };
const ORG = "org-1";

beforeEach(() => {
	rows.length = 0;
});

describe("generic task store", () => {
	it("mints namespaced generic-<uuid> ids", () => {
		const id = newGenericTaskId();
		expect(id.startsWith("generic-")).toBe(true);
		expect(isGenericTaskId(id)).toBe(true);
		expect(isGenericTaskId("tedi:x:y")).toBe(false);
		expect(isGenericTaskId("bare-run-id")).toBe(false);
	});

	it("creates a working task and projects it to McpTaskState", async () => {
		const taskId = newGenericTaskId();
		await createGenericTask({
			env: ENV,
			taskId,
			orgId: ORG,
			appId: "app-1",
			toolName: "do_thing",
			inputArgs: { a: 1 },
		});
		const state = await getGenericTaskState(ENV, taskId, ORG);
		expect(state.status).toBe("working");
		expect(state.taskId).toBe(taskId);
		expect(typeof state.pollIntervalMs).toBe("number");
		expect(state.ttlMs).toBeGreaterThan(0);
	});

	it("returns -32602 for an unknown id and for a foreign org", async () => {
		const taskId = newGenericTaskId();
		await createGenericTask({
			env: ENV,
			taskId,
			orgId: ORG,
			appId: "app-1",
			toolName: "do_thing",
		});
		await expect(
			getGenericTaskState(ENV, "generic-missing", ORG),
		).rejects.toMatchObject({
			code: -32_602,
		});
		await expect(
			getGenericTaskState(ENV, taskId, "other-org"),
		).rejects.toMatchObject({
			code: -32_602,
		});
	});

	it("hides a user-owned task from another user in the same org", async () => {
		const taskId = newGenericTaskId();
		await createGenericTask({
			env: ENV,
			taskId,
			orgId: ORG,
			appId: "app-1",
			toolName: "do_thing",
			caller: { userId: "user-a" },
		});
		expect(rows.find((row) => row.taskId === taskId)?.subjectUserId).toBe(
			"user-a",
		);
		await expect(
			getGenericTaskState(ENV, taskId, ORG, "user-b"),
		).rejects.toMatchObject({ code: -32_602 });
		await expect(
			cancelGenericTask(ENV, taskId, ORG, "user-b"),
		).rejects.toMatchObject({ code: -32_602 });
		await expect(
			updateGenericTaskInput(ENV, taskId, ORG, {}, "user-b"),
		).rejects.toMatchObject({ code: -32_602 });
		await expect(
			getGenericTaskState(ENV, taskId, ORG, "user-a"),
		).resolves.toMatchObject({
			taskId,
		});
	});

	it("cancel marks the task cancelled and is idempotently terminal", async () => {
		const taskId = newGenericTaskId();
		await createGenericTask({
			env: ENV,
			taskId,
			orgId: ORG,
			appId: "app-1",
			toolName: "do_thing",
		});
		const state = await cancelGenericTask(ENV, taskId, ORG);
		expect(state.status).toBe("cancelled");
		// Cancelling again on a terminal task errors.
		await expect(cancelGenericTask(ENV, taskId, ORG)).rejects.toMatchObject({
			code: -32_000,
		});
	});

	it("update stores input responses (MRTR)", async () => {
		const taskId = newGenericTaskId();
		await createGenericTask({
			env: ENV,
			taskId,
			orgId: ORG,
			appId: "app-1",
			toolName: "do_thing",
		});
		await updateGenericTaskInput(ENV, taskId, ORG, { answer: "yes" });
		const row = rows.find((r) => r.taskId === taskId);
		expect(row?.inputResponses).toMatchObject({ answer: "yes" });
	});

	it("snapshots the exec-config alongside the input for the workflow", async () => {
		const taskId = newGenericTaskId();
		await createGenericTask({
			env: ENV,
			taskId,
			orgId: ORG,
			appId: "app-1",
			toolName: "home__async_canary",
			inputArgs: { limit: 5 },
			execConfig: {
				transport: "rpc",
				endpoint: "kernelRuntime/readRunSet",
				responsePath: "json",
			},
		});
		const row = rows.find((r) => r.taskId === taskId);
		expect(row?.inputRequests).toMatchObject({
			input: { limit: 5 },
			execConfig: { transport: "rpc", endpoint: "kernelRuntime/readRunSet" },
		});
	});

	it("persists the caller identity-references block into inputRequests", async () => {
		const taskId = newGenericTaskId();
		await createGenericTask({
			env: ENV,
			taskId,
			orgId: ORG,
			appId: "app-1",
			toolName: "home__async_canary",
			inputArgs: { limit: 5 },
			execConfig: { transport: "rpc", endpoint: "kernelRuntime/readRunSet" },
			caller: {
				authType: "oauth",
				userId: "user-uuid",
				organizationId: ORG,
				clientId: "oauth-client-id",
				connectionLabel: "promptwatch",
			},
		});
		const row = rows.find((r) => r.taskId === taskId);
		expect(row?.inputRequests).toMatchObject({
			input: { limit: 5 },
			execConfig: { transport: "rpc", endpoint: "kernelRuntime/readRunSet" },
			caller: {
				authType: "oauth",
				userId: "user-uuid",
				organizationId: ORG,
				clientId: "oauth-client-id",
				connectionLabel: "promptwatch",
			},
		});
	});

	it("NEVER persists a token/bearer or scopes/credentialMode in the caller block", async () => {
		const taskId = newGenericTaskId();
		await createGenericTask({
			env: ENV,
			taskId,
			orgId: ORG,
			appId: "app-1",
			toolName: "home__async_canary",
			inputArgs: { limit: 5 },
			caller: {
				authType: "tedi",
				tediId: "tedi-uuid",
				organizationId: ORG,
				kernel: true,
			},
		});
		const row = rows.find((r) => r.taskId === taskId);
		const serialized = JSON.stringify(row?.inputRequests);
		// Negative: no credential/token-shaped key may leak into the durable row.
		for (const forbidden of [
			"token",
			"bearer",
			"bearerToken",
			"accessToken",
			"access_token",
			"Authorization",
			"authorization",
		]) {
			expect(serialized.toLowerCase()).not.toContain(forbidden.toLowerCase());
		}
		const caller = (row?.inputRequests as { caller?: Record<string, unknown> })
			?.caller;
		expect(caller).toBeDefined();
		// Negative: scopes and credentialMode are deliberately not captured.
		expect(caller).not.toHaveProperty("scopes");
		expect(caller).not.toHaveProperty("credentialMode");
		expect(caller).not.toHaveProperty("token");
		expect(caller).not.toHaveProperty("bearerToken");
		expect(caller).not.toHaveProperty("accessToken");
		// Positive: only the allowed identity references survive.
		expect(caller).toMatchObject({
			authType: "tedi",
			tediId: "tedi-uuid",
			organizationId: ORG,
			kernel: true,
		});
	});

	it("omits the caller block entirely when no caller is captured", async () => {
		const taskId = newGenericTaskId();
		await createGenericTask({
			env: ENV,
			taskId,
			orgId: ORG,
			appId: "app-1",
			toolName: "do_thing",
			inputArgs: { a: 1 },
		});
		const row = rows.find((r) => r.taskId === taskId);
		expect(row?.inputRequests).not.toHaveProperty("caller");
	});

	it("returns the existing row id instead of duplicating a handle+org on create", async () => {
		const taskId = newGenericTaskId();
		const first = await createGenericTask({
			env: ENV,
			taskId,
			orgId: ORG,
			appId: "app-1",
			toolName: "do_thing",
		});
		const second = await createGenericTask({
			env: ENV,
			taskId,
			orgId: ORG,
			appId: "app-1",
			toolName: "do_thing",
		});
		expect(second).toBe(first);
		expect(rows.filter((r) => r.taskId === taskId)).toHaveLength(1);
		// A different org still gets its own row under the same handle.
		const other = await createGenericTask({
			env: ENV,
			taskId,
			orgId: "other-org",
			appId: "app-1",
			toolName: "do_thing",
		});
		expect(other).not.toBe(first);
		expect(rows.filter((r) => r.taskId === taskId)).toHaveLength(2);
	});

	it("resolves concurrent same-org creates to one row", async () => {
		const taskId = newGenericTaskId();
		// Both creates race through the SELECT-then-INSERT window: the
		// deterministic row id lets the PRIMARY KEY arbitrate instead of
		// stacking a second, permanently ambiguous row.
		const [first, second] = await Promise.all([
			createGenericTask({
				env: ENV,
				taskId,
				orgId: ORG,
				appId: "app-1",
				toolName: "do_thing",
			}),
			createGenericTask({
				env: ENV,
				taskId,
				orgId: ORG,
				appId: "app-1",
				toolName: "do_thing",
			}),
		]);
		expect(second).toBe(first);
		expect(rows.filter((r) => r.taskId === taskId)).toHaveLength(1);
		// A sequential retry after the race still returns the surviving row.
		expect(
			await createGenericTask({
				env: ENV,
				taskId,
				orgId: ORG,
				appId: "app-1",
				toolName: "do_thing",
			}),
		).toBe(first);
	});

	it("keeps a legacy random-id row as the create winner under concurrency", async () => {
		const taskId = newGenericTaskId();
		// A row written before deterministic ids existed keeps its identity:
		// concurrent retries bind it instead of adding a second row.
		rows.push({
			id: "legacy-random-id",
			taskId,
			orgId: ORG,
			appId: "app-1",
			toolName: "do_thing",
			status: "working",
			subjectUserId: null,
		});
		const [first, second] = await Promise.all([
			createGenericTask({
				env: ENV,
				taskId,
				orgId: ORG,
				appId: "app-1",
				toolName: "do_thing",
			}),
			createGenericTask({
				env: ENV,
				taskId,
				orgId: ORG,
				appId: "app-1",
				toolName: "do_thing",
			}),
		]);
		expect(first).toBe("legacy-random-id");
		expect(second).toBe("legacy-random-id");
		expect(rows.filter((r) => r.taskId === taskId)).toHaveLength(1);
	});

	it("resolves a repeated handle through the org boundary and writes only that row", async () => {
		// Live D1 never enforced task_id uniqueness, so the same public handle
		// can exist in several orgs. Reads and mutations must bind
		// (handle + org) and then the resolved row id — never the bare handle.
		const taskId = newGenericTaskId();
		await createGenericTask({
			env: ENV,
			taskId,
			orgId: ORG,
			appId: "app-1",
			toolName: "do_thing",
		});
		await createGenericTask({
			env: ENV,
			taskId,
			orgId: "other-org",
			appId: "app-1",
			toolName: "do_thing",
		});
		expect((await getGenericTaskState(ENV, taskId, ORG)).status).toBe(
			"working",
		);
		await cancelGenericTask(ENV, taskId, "other-org");
		expect(
			rows.find((r) => r.taskId === taskId && r.orgId === ORG)?.status,
		).toBe("working");
		expect(
			rows.find((r) => r.taskId === taskId && r.orgId === "other-org")?.status,
		).toBe("cancelled");
	});

	it("fails closed when a handle names more than one row in the org", async () => {
		const taskId = newGenericTaskId();
		// Same-org duplicate handles are ambiguous: nothing may read or mutate
		// either row.
		rows.push(
			{
				id: "row-a",
				taskId,
				orgId: ORG,
				appId: "app-1",
				toolName: "do_thing",
				status: "working",
				subjectUserId: null,
			},
			{
				id: "row-b",
				taskId,
				orgId: ORG,
				appId: "app-1",
				toolName: "do_thing",
				status: "working",
				subjectUserId: null,
			},
		);
		await expect(getGenericTaskState(ENV, taskId, ORG)).rejects.toMatchObject({
			code: -32_602,
		});
		await expect(cancelGenericTask(ENV, taskId, ORG)).rejects.toMatchObject({
			code: -32_602,
		});
		await expect(
			updateGenericTaskInput(ENV, taskId, ORG, { answer: "yes" }),
		).rejects.toMatchObject({ code: -32_602 });
		expect(rows.every((r) => r.status === "working")).toBe(true);
		expect(rows.every((r) => r.inputResponses === undefined)).toBe(true);
	});

	it("projects an expired working task as failed", async () => {
		const taskId = newGenericTaskId();
		await createGenericTask({
			env: ENV,
			taskId,
			orgId: ORG,
			appId: "app-1",
			toolName: "do_thing",
			ttlMs: 1,
		});
		// Force expiry.
		const row = rows.find((r) => r.taskId === taskId);
		if (row) row.expiresAt = new Date(Date.now() - 1000).toISOString();
		const state = await getGenericTaskState(ENV, taskId, ORG);
		expect(state.status).toBe("failed");
		expect(state.error?.code).toBe(-32_603);
	});
});
