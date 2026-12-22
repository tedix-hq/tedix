import { coreTable, type CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import { mcpTasks } from "@tedix/db/schema/mcp-tasks";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { expect, it, vi } from "vite-plus/test";
import { startGenericTask } from "./generic-task-handoff";
import type { AppTool, ServerContext } from "./server-context";

vi.mock("@tedix/db/core-store/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/core-store/client")>()),
	createCoreStore: () => createMigratedPostgres(),
}));

it("persists only caller identity during Postgres task handoff", async () => {
	await checkHandoff({ CORE_STORE: "postgres" });
}, 30000);

it("persists only caller identity during D1 task handoff", async () => {
	const sqlite = createMigratedSqlite();
	try {
		await checkHandoff({ DB: createD1Facade(sqlite, { maxBoundParams: 100 }) });
	} finally {
		sqlite.close();
	}
});

async function checkHandoff(env: CoreStoreEnv) {
	await withCoreStore(env, async () => {
		const identity = {
			authType: "tedi",
			tediId: "tedi-1",
			organizationId: "org-1",
			kernel: true,
		} as const;
		const callerIdentity = {
			...identity,
			token: "test-only",
			scopes: ["tasks:write"],
			credentialMode: "tedi",
		};
		const result = await startGenericTask(
			{
				env,
				appId: "app-1",
				ctx: {},
				callerIdentity,
			} as unknown as ServerContext,
			{ toolId: "run_task" } as AppTool,
			{ limit: 5 },
			{ transport: "rpc", endpoint: "tasks/run" },
			identity.organizationId,
			{ create: async ({ params }) => ({ id: params.taskId }) },
			{ integrity: "trusted", confidentiality: "private" },
		);

		const db = coreDb(env);
		const [row] = await db.select().from(coreTable(db, mcpTasks));
		const taskId = result?.structuredContent?.taskId;
		expect(row).toMatchObject({ taskId, workflowId: taskId });
		expect(row?.inputRequests?.caller).toEqual(identity);
		expect(JSON.stringify(row?.inputRequests)).not.toMatch(
			/token|bearer|authorization|test-only|scopes|tasks:write|credentialMode/i,
		);
	});
}
