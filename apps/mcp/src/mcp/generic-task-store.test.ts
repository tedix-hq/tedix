import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import { mcpTasks } from "@tedix/db/schema-pg/tables/mcp";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { expect, it, vi } from "vite-plus/test";
import { startGenericTask } from "./generic-task-handoff";
import type { AppTool, ServerContext } from "./server-context";

vi.mock("@tedix/db/core-store/client", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/core-store/client")>()),
	createCoreStore: () => createMigratedPostgres(),
}));

it("persists only caller identity during task handoff", async () => {
	const env = { CORE_STORE: "postgres" };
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
		const [row] = await db.select().from(mcpTasks);
		const taskId = result?.structuredContent?.taskId;
		expect(row).toMatchObject({ taskId, workflowId: taskId });
		expect(row?.inputRequests?.caller).toEqual(identity);
		expect(JSON.stringify(row?.inputRequests)).not.toMatch(
			/token|bearer|authorization|test-only|scopes|tasks:write|credentialMode/i,
		);
	});
}, 30000);
