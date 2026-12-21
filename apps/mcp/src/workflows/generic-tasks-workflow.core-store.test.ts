import { AsyncResource } from "node:async_hooks";
import { createCoreStore, coreTable } from "@tedix/db/core-store/client";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import { mcpTasks } from "@tedix/db/schema/mcp-tasks";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { eq } from "drizzle-orm";
import { expect, it, vi } from "vite-plus/test";
import { GenericTasksWorkflow } from "./generic-tasks-workflow";

vi.mock("@tedix/db/core-store/client", async (original) => ({
	...(await original<typeof import("@tedix/db/core-store/client")>()),
	createCoreStore: vi.fn(),
}));
vi.mock("../subscription-publisher", () => ({
	publishMcpTaskNotification: vi.fn(),
}));

it("completes and cancels tasks across detached step callbacks on Postgres", async () => {
	const pg = await createMigratedPostgres();
	const engine = new AsyncResource("workflow-engine");
	const close = vi.fn(async () => {});
	const fetch = vi.fn(
		async () =>
			new Response(JSON.stringify({ json: { ok: true } }), {
				headers: { "content-type": "application/json" },
			}),
	);
	const env = {
		CORE_STORE: "postgres",
		API_SERVICE: { fetch },
	} as unknown as CloudflareEnv;
	try {
		vi.mocked(createCoreStore).mockImplementation(async () => {
			// A callback must use its own client, never the one captured by run().
			const db = new Proxy(pg.db, {
				get(target, key, receiver) {
					if (key === "select" || key === "update")
						expect(coreDb(env)).toBe(db);
					return Reflect.get(target, key, receiver);
				},
			});
			return { db, close };
		});
		const workflow = new GenericTasksWorkflow(
			{ waitUntil: vi.fn() } as never,
			env,
		);
		const steps: string[] = [];
		const step = {
			do(name: string, callback: () => Promise<unknown>) {
				steps.push(name);
				return engine.runInAsyncScope(async () => {
					expect(() => coreDb(env)).toThrow("requires a withCoreStore scope");
					const closedBefore = close.mock.calls.length;
					const result = await callback();
					expect(close).toHaveBeenCalledTimes(closedBefore + 1);
					return result;
				});
			},
		};
		for (const cancelled of [false, true]) {
			const taskId = `generic-${crypto.randomUUID()}`;
			const taskRowId = crypto.randomUUID();
			await withCoreStore(env, async () => {
				const db = coreDb(env);
				await db.insert(coreTable(db, mcpTasks)).values({
					id: taskRowId,
					taskId,
					orgId: "org-example",
					appId: "app-example",
					toolName: "example_read",
					cancelRequestedAt: cancelled ? new Date().toISOString() : null,
					inputRequests: {
						input: {},
						execConfig: {
							transport: "rpc",
							endpoint: "kernelRuntime/readRunSet",
						},
					},
				});
			});
			await workflow.run(
				{ payload: { taskId, taskRowId, orgId: "org-example" } } as never,
				step as never,
			);
			await withCoreStore(env, async () => {
				const db = coreDb(env);
				const table = coreTable(db, mcpTasks);
				const [row] = await db
					.select()
					.from(table)
					.where(eq(table.taskId, taskId));
				expect(row?.status).toBe(cancelled ? "cancelled" : "completed");
				if (!cancelled)
					expect(row?.result).toMatchObject({
						structuredContent: { ok: true },
					});
			});
		}
		// The store test covers legacy duplicate handles. Postgres enforces
		// uniqueness; exercise a mismatched handle and row ID here.
		const taskId = `generic-${crypto.randomUUID()}`;
		const boundRowId = crypto.randomUUID();
		const foreignRowId = crypto.randomUUID();
		for (const [rowId, orgId, handle] of [
			[boundRowId, "org-a", taskId],
			[foreignRowId, "org-b", `generic-${crypto.randomUUID()}`],
		] as const) {
			await withCoreStore(env, async () => {
				const db = coreDb(env);
				await db.insert(coreTable(db, mcpTasks)).values({
					id: rowId,
					taskId: handle,
					orgId,
					appId: "app-example",
					toolName: "example_read",
					inputRequests: {
						input: {},
						execConfig: {
							transport: "rpc",
							endpoint: "kernelRuntime/readRunSet",
						},
					},
				});
			});
		}
		// Another organization's row id never resolves under this org.
		await workflow.run(
			{
				payload: { taskId, taskRowId: foreignRowId, orgId: "org-a" },
			} as never,
			step as never,
		);
		expect(fetch).toHaveBeenCalledTimes(1);
		await workflow.run(
			{ payload: { taskId, taskRowId: boundRowId, orgId: "org-a" } } as never,
			step as never,
		);
		await withCoreStore(env, async () => {
			const db = coreDb(env);
			const table = coreTable(db, mcpTasks);
			const [bound] = await db
				.select()
				.from(table)
				.where(eq(table.id, boundRowId));
			expect(bound?.status).toBe("completed");
			const foreign = await db
				.select()
				.from(table)
				.where(eq(table.orgId, "org-b"));
			expect(foreign).toHaveLength(1);
			expect(foreign[0]?.status).toBe("working");
		});
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(steps).toEqual([
			"load-task",
			"dispatch",
			"write-terminal",
			"load-task",
			"write-cancelled",
			"load-task",
			"load-task",
			"dispatch",
			"write-terminal",
		]);
	} finally {
		engine.emitDestroy();
		await pg.close();
	}
});
