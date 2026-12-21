import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { createDbClient, type DbClient } from "@tedix/db/client";
import { coreTable, type CoreStoreEnv } from "@tedix/db/core-store/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { mcpTasks } from "@tedix/db/schema/mcp-tasks";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { eq } from "drizzle-orm";
import { flowWatchTaskId, settleFlowWatchTask } from "./flow-watch-task";
import { publishMcpTaskNotification } from "../subscription-publisher";
import {
	cancelGenericTask,
	createGenericTask,
	type CreateGenericTaskInput,
	getGenericTaskState,
	readGenericTaskInputSnapshot,
	updateGenericTaskInput,
} from "./generic-task-store";

const fixtureStore = vi.hoisted(() => ({ db: null as DbClient | null }));
// Keep the real scope and table selection; replace only the network client.
vi.mock("@tedix/db/core-store/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/core-store/client")>()),
	createCoreStore: () => ({ db: fixtureStore.db!, close: async () => {} }),
}));
vi.mock("../subscription-publisher", () => ({
	publishMcpTaskNotification: vi.fn(async () => {}),
}));

for (const store of ["d1", "postgres"] as const) {
	describe(`generic tasks ${store}`, () => {
		let db: DbClient;
		let env: CoreStoreEnv;
		let table: typeof mcpTasks;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				env = { DB: createD1Facade(sqlite, { maxBoundParams: 100 }) };
				db = createDbClient(env.DB!);
				close = () => sqlite.close();
			} else {
				const fixture = await createMigratedPostgres();
				db = fixture.db;
				close = fixture.close;
				// No D1 binding: a misplaced D1 read or replica access must fail.
				env = { CORE_STORE: "postgres" };
				fixtureStore.db = db;
			}
			table = coreTable(db, mcpTasks);
		}, 30000);
		afterAll(async () => {
			await close?.();
		});

		const taskDefaults = { orgId: "org", appId: "app", toolName: "ask" };
		const createTask = (
			taskId: string,
			options: Partial<Omit<CreateGenericTaskInput, "env" | "taskId">> = {},
		) => createGenericTask({ ...taskDefaults, ...options, env, taskId });
		const rowsFor = (taskId: string) =>
			db.select().from(table).where(eq(table.taskId, taskId));

		it("keeps cross-org task handles isolated at the store boundary", async () => {
			await withCoreStore(env, async () => {
				// Live D1 never enforced task_id uniqueness; the same public handle
				// can exist in several orgs. Reads and writes must bind
				// (handle + org) and then the resolved row id.
				const taskId = `generic-${crypto.randomUUID()}`;
				const ownRowId = await createTask(taskId);
				if (store === "postgres") {
					await expect(
						createTask(taskId, { orgId: "foreign" }),
					).rejects.toThrow(/left no readable row/);
					const rows = await rowsFor(taskId);
					expect(rows).toMatchObject([{ id: ownRowId, orgId: "org" }]);
					return;
				}
				await createTask(taskId, { orgId: "foreign" });
				// A cancel binds the caller's org row only.
				expect(await cancelGenericTask(env, taskId, "foreign")).toMatchObject({
					status: "cancelled",
				});
				const [own] = await db
					.select()
					.from(table)
					.where(eq(table.id, ownRowId));
				expect(own?.status).toBe("working");
				expect(await getGenericTaskState(env, taskId, "org")).toMatchObject({
					status: "working",
				});

				// A same-org duplicate makes ownership ambiguous: every read and
				// mutation fails closed and neither row changes.
				const ambiguousId = `generic-${crypto.randomUUID()}`;
				await createTask(ambiguousId);
				await db.insert(table).values({
					id: crypto.randomUUID(),
					taskId: ambiguousId,
					...taskDefaults,
					status: "working",
				});
				await expect(
					getGenericTaskState(env, ambiguousId, "org"),
				).rejects.toMatchObject({ code: -32602 });
				await expect(
					readGenericTaskInputSnapshot(env, ambiguousId, "org"),
				).resolves.toBeNull();
				await expect(
					cancelGenericTask(env, ambiguousId, "org"),
				).rejects.toMatchObject({ code: -32602 });
				await expect(
					updateGenericTaskInput(env, ambiguousId, "org", {}),
				).rejects.toMatchObject({ code: -32602 });
				await expect(createTask(ambiguousId)).rejects.toThrow(/ambiguous/);
				expect(await rowsFor(ambiguousId)).toMatchObject([
					{ status: "working", inputResponses: null },
					{ status: "working", inputResponses: null },
				]);
			});
		});

		if (store === "d1") return; // Only legacy duplicate-handle behavior needs D1.

		it("leaves a flow watch task untouched when the run is still running", async () => {
			await withCoreStore(env, async () => {
				const runId = crypto.randomUUID();
				const rowId = await createTask(flowWatchTaskId(runId), {
					toolName: "flow.watch",
				});
				const readRow = () =>
					db.select().from(table).where(eq(table.id, rowId));
				const before = await readRow();
				vi.mocked(publishMcpTaskNotification).mockClear();

				await expect(
					settleFlowWatchTask(env as CloudflareEnv, {
						organizationId: "org",
						runId,
						status: "running",
					}),
				).resolves.toBe(false);
				expect(await readRow()).toEqual(before);
				expect(publishMcpTaskNotification).not.toHaveBeenCalled();
			});
		});

		it("resolves concurrent same-org creates to one row", async () => {
			await withCoreStore(env, async () => {
				const taskId = `generic-${crypto.randomUUID()}`;
				const [first, second] = await Promise.all([
					createTask(taskId),
					createTask(taskId),
				]);
				expect(second).toBe(first);
				expect(await rowsFor(taskId)).toMatchObject([{ id: first }]);
				// A sequential retry after the race returns the surviving row.
				expect(await createTask(taskId)).toBe(first);
			});
		});

		it("enforces ownership while updating, cancelling and expiring tasks", async () => {
			await withCoreStore(env, async () => {
				const taskId = `generic-${crypto.randomUUID()}`;
				await createTask(taskId, { caller: { userId: "owner" } });
				await expect(
					getGenericTaskState(env, taskId, "foreign", "owner"),
				).rejects.toMatchObject({ code: -32602 });
				await expect(
					updateGenericTaskInput(env, taskId, "org", {}, "stranger"),
				).rejects.toMatchObject({ code: -32602 });
				await expect(
					cancelGenericTask(env, taskId, "org", "stranger"),
				).rejects.toMatchObject({ code: -32602 });
				await db
					.update(table)
					.set({ status: "input_required" })
					.where(eq(table.taskId, taskId));
				await updateGenericTaskInput(
					env,
					taskId,
					"org",
					{ answer: "yes" },
					"owner",
				);
				const [row] = await rowsFor(taskId);
				expect(row).toMatchObject({
					status: "working",
					inputResponses: { answer: "yes" },
				});
				expect(
					await cancelGenericTask(env, taskId, "org", "owner"),
				).toMatchObject({ status: "cancelled" });
				await expect(
					updateGenericTaskInput(env, taskId, "org", {}, "owner"),
				).rejects.toMatchObject({ code: -32000 });
				const expiredId = `generic-${crypto.randomUUID()}`;
				await createTask(expiredId, { ttlMs: -1 });
				expect(
					await getGenericTaskState(env, expiredId, "org", undefined, {
						preferReplica: true,
					}),
				).toMatchObject({ status: "failed", error: { code: -32603 } });
			});
		});
	});
}
