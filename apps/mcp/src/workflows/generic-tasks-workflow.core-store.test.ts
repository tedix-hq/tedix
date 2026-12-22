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
		const step = {
			do(_name: string, callback: () => Promise<unknown>) {
				return engine.runInAsyncScope(async () => {
					expect(() => coreDb(env)).toThrow();
					const closedBefore = close.mock.calls.length;
					const result = await callback();
					expect(close).toHaveBeenCalledTimes(closedBefore + 1);
					return result;
				});
			},
		};
		const cancelledTaskId = `generic-${crypto.randomUUID()}`;
		const cancelledRowId = crypto.randomUUID();
		const taskId = `generic-${crypto.randomUUID()}`;
		const boundRowId = crypto.randomUUID();
		const foreignRowId = crypto.randomUUID();
		for (const [rowId, orgId, handle] of [
			[cancelledRowId, "org-a", cancelledTaskId],
			[boundRowId, "org-a", taskId],
			[foreignRowId, "org-b", `generic-${crypto.randomUUID()}`],
		] as const) {
			await withCoreStore(env, async () => {
				const db = coreDb(env);
				await db.insert(coreTable(db, mcpTasks)).values({
					id: rowId,
					taskId: handle,
					orgId,
					cancelRequestedAt:
						rowId === cancelledRowId ? new Date().toISOString() : null,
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
		await workflow.run(
			{
				payload: {
					taskId: cancelledTaskId,
					taskRowId: cancelledRowId,
					orgId: "org-a",
				},
			} as never,
			step as never,
		);
		// Another organization's row id never resolves under this org.
		await workflow.run(
			{
				payload: { taskId, taskRowId: foreignRowId, orgId: "org-a" },
			} as never,
			step as never,
		);
		expect(fetch).not.toHaveBeenCalled();
		await workflow.run(
			{ payload: { taskId, taskRowId: boundRowId, orgId: "org-a" } } as never,
			step as never,
		);
		await withCoreStore(env, async () => {
			const db = coreDb(env);
			const table = coreTable(db, mcpTasks);
			const [cancelled] = await db
				.select()
				.from(table)
				.where(eq(table.id, cancelledRowId));
			expect(cancelled?.status).toBe("cancelled");
			const [bound] = await db
				.select()
				.from(table)
				.where(eq(table.id, boundRowId));
			expect(bound).toMatchObject({
				status: "completed",
				result: { structuredContent: { ok: true } },
			});
			const foreign = await db
				.select()
				.from(table)
				.where(eq(table.orgId, "org-b"));
			expect(foreign).toHaveLength(1);
			expect(foreign[0]?.status).toBe("working");
		});
		expect(fetch).toHaveBeenCalledTimes(1);
	} finally {
		engine.emitDestroy();
		await pg.close();
	}
});
