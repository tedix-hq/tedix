import { AsyncResource } from "node:async_hooks";
import { fileURLToPath, URL } from "node:url";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { afterAll, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { createDbClient, type DbClient } from "@tedix/db/client";
import { coreTable, type CoreStoreEnv } from "@tedix/db/core-store/client";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { mcpTasks } from "@tedix/db/schema/mcp-tasks";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { createPGliteFacade } from "@tedix/db/test/pglite-facade";
import { eq } from "drizzle-orm";
import { flowWatchTaskId, settleFlowWatchTask } from "./flow-watch-task";
import { publishMcpTaskNotification } from "../subscription-publisher";
import {
	cancelGenericTask,
	createGenericTask,
	getGenericTaskState,
	readGenericTaskInputSnapshot,
	updateGenericTaskInput,
} from "./generic-task-store";
import { GenericTasksWorkflow } from "../workflows/generic-tasks-workflow";

const fixtureStore = vi.hoisted(() => ({ db: null as DbClient | null }));
// Keep the real scope and table selection; replace only the network client.
vi.mock("@tedix/db/core-store/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/core-store/client")>()),
	createCoreStore: () => ({ db: fixtureStore.db!, close: async () => {} }),
}));
vi.mock("cloudflare:workers", () => ({
	WorkflowEntrypoint: class {
		constructor(
			public ctx: unknown,
			public env: unknown,
		) {}
	},
}));
vi.mock("../subscription-publisher", () => ({
	publishMcpTaskNotification: vi.fn(async () => {}),
}));

for (const store of ["d1", "postgres"] as const) {
	describe(`generic tasks ${store}`, () => {
		let db: DbClient;
		let env: CoreStoreEnv;
		let close: () => void | Promise<void>;
		beforeAll(async () => {
			if (store === "d1") {
				const sqlite = createMigratedSqlite();
				env = { DB: createD1Facade(sqlite, { maxBoundParams: 100 }) };
				db = createDbClient(env.DB!);
				close = () => sqlite.close();
			} else {
				const fixture = await createPGliteFacade();
				db = fixture.db;
				close = fixture.close;
				for (const migration of readMigrationFiles({
					migrationsFolder: fileURLToPath(
						new URL("../../../../packages/db/drizzle-pg", import.meta.url),
					),
				})) {
					for (const ddl of migration.sql) await fixture.engine.exec(ddl);
				}
				// No D1 binding: a misplaced D1 read or replica access must fail.
				env = { CORE_STORE: "postgres" };
				fixtureStore.db = db;
			}
		}, 30000);
		afterAll(async () => {
			await close?.();
		});

		it("leaves a flow watch task untouched when the run is still running", async () => {
			await withCoreStore(env, async () => {
				const runId = crypto.randomUUID();
				const organizationId = "org";
				const rowId = await createGenericTask({
					env,
					taskId: flowWatchTaskId(runId),
					orgId: organizationId,
					appId: "app",
					toolName: "flow.watch",
				});
				const table = coreTable(db, mcpTasks);
				const readRow = () =>
					db.select().from(table).where(eq(table.id, rowId));
				const before = await readRow();
				expect(before).toMatchObject([{ status: "working" }]);
				vi.mocked(publishMcpTaskNotification).mockClear();

				await expect(
					settleFlowWatchTask(env as CloudflareEnv, {
						organizationId,
						runId,
						status: "running",
					}),
				).resolves.toBe(false);
				expect(await readRow()).toEqual(before);
				expect(publishMcpTaskNotification).not.toHaveBeenCalled();
			});
		});

		it("keeps cross-org task handles isolated at the store boundary", async () => {
			await withCoreStore(env, async () => {
				// Live D1 never enforced task_id uniqueness; the same public handle
				// can exist in several orgs. Reads and writes must bind
				// (handle + org) and then the resolved row id.
				const taskId = `generic-${crypto.randomUUID()}`;
				const ownRowId = await createGenericTask({
					env,
					taskId,
					orgId: "org",
					appId: "app",
					toolName: "ask",
				});
				if (store === "postgres") {
					await expect(
						createGenericTask({
							env,
							taskId,
							orgId: "foreign",
							appId: "app",
							toolName: "ask",
						}),
					).rejects.toThrow(/left no readable row/);
					const table = coreTable(db, mcpTasks);
					const rows = await db
						.select()
						.from(table)
						.where(eq(table.taskId, taskId));
					expect(rows).toMatchObject([{ id: ownRowId, orgId: "org" }]);
					return;
				}
				const foreignRowId = await createGenericTask({
					env,
					taskId,
					orgId: "foreign",
					appId: "app",
					toolName: "ask",
				});
				expect(foreignRowId).not.toBe(ownRowId);
				expect(await getGenericTaskState(env, taskId, "org")).toMatchObject({
					status: "working",
				});
				// A cancel binds the caller's org row only.
				expect(await cancelGenericTask(env, taskId, "foreign")).toMatchObject({
					status: "cancelled",
				});
				const table = coreTable(db, mcpTasks);
				const [own] = await db
					.select()
					.from(table)
					.where(eq(table.id, ownRowId));
				expect(own?.status).toBe("working");
				// Re-creating the same handle+org is idempotent — no second row.
				expect(
					await createGenericTask({
						env,
						taskId,
						orgId: "org",
						appId: "app",
						toolName: "ask",
					}),
				).toBe(ownRowId);

				// A same-org duplicate makes ownership ambiguous: every read and
				// mutation fails closed and neither row changes.
				const ambiguousId = `generic-${crypto.randomUUID()}`;
				await createGenericTask({
					env,
					taskId: ambiguousId,
					orgId: "org",
					appId: "app",
					toolName: "ask",
				});
				await db.insert(table).values({
					id: crypto.randomUUID(),
					taskId: ambiguousId,
					orgId: "org",
					appId: "app",
					toolName: "ask",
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
				await expect(
					createGenericTask({
						env,
						taskId: ambiguousId,
						orgId: "org",
						appId: "app",
						toolName: "ask",
					}),
				).rejects.toThrow(/ambiguous/);
				const stuck = await db
					.select()
					.from(table)
					.where(eq(table.taskId, ambiguousId));
				expect(stuck).toHaveLength(2);
				expect(stuck.every((row) => row.status === "working")).toBe(true);
			});
		});

		it("resolves concurrent same-org creates to one row", async () => {
			await withCoreStore(env, async () => {
				// Both creates race through the SELECT-then-INSERT window; the
				// deterministic row id lets the PRIMARY KEY arbitrate instead of
				// stacking a permanently ambiguous second row.
				const taskId = `generic-${crypto.randomUUID()}`;
				const [first, second] = await Promise.all([
					createGenericTask({
						env,
						taskId,
						orgId: "org",
						appId: "app",
						toolName: "ask",
					}),
					createGenericTask({
						env,
						taskId,
						orgId: "org",
						appId: "app",
						toolName: "ask",
					}),
				]);
				expect(second).toBe(first);
				const table = coreTable(db, mcpTasks);
				const stored = await db
					.select()
					.from(table)
					.where(eq(table.taskId, taskId));
				expect(stored).toHaveLength(1);
				// A sequential retry after the race returns the surviving row.
				expect(
					await createGenericTask({
						env,
						taskId,
						orgId: "org",
						appId: "app",
						toolName: "ask",
					}),
				).toBe(first);
			});
		});

		it("enforces ownership while updating, cancelling and expiring tasks", async () => {
			await withCoreStore(env, async () => {
				const taskId = `generic-${crypto.randomUUID()}`;
				await createGenericTask({
					env,
					taskId,
					orgId: "org",
					appId: "app",
					toolName: "ask",
					caller: { userId: "owner" },
				});
				await expect(
					getGenericTaskState(env, taskId, "foreign", "owner"),
				).rejects.toMatchObject({ code: -32602 });
				await expect(
					updateGenericTaskInput(env, taskId, "org", {}, "stranger"),
				).rejects.toMatchObject({ code: -32602 });
				await expect(
					cancelGenericTask(env, taskId, "org", "stranger"),
				).rejects.toMatchObject({ code: -32602 });
				const table = coreTable(db, mcpTasks);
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
				const [row] = await db
					.select()
					.from(table)
					.where(eq(table.taskId, taskId));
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
				await createGenericTask({
					env,
					taskId: expiredId,
					orgId: "org",
					appId: "app",
					toolName: "expired",
					ttlMs: -1,
				});
				expect(
					await getGenericTaskState(env, expiredId, "org", undefined, {
						preferReplica: true,
					}),
				).toMatchObject({ status: "failed", error: { code: -32603 } });
			});
		});
	});
}
