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

import { newGenericTaskId } from "./generic-task-id";
import { createGenericTask } from "./generic-task-store";

const ENV = { DB: {} as D1Database };
const ORG = "org-1";

beforeEach(() => {
	rows.length = 0;
});

describe("generic task store", () => {
	it("NEVER persists a token/bearer or scopes/credentialMode in the caller block", async () => {
		const taskId = newGenericTaskId();
		await createGenericTask({
			env: ENV,
			taskId,
			orgId: ORG,
			appId: "app-1",
			toolName: "home__run_async_task_canary",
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
});
