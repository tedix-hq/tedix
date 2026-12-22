import { createDbClient } from "@tedix/db/client";
import { mcpTasks } from "@tedix/db/schema/mcp-tasks";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { expect, it, vi } from "vite-plus/test";
import { startGenericTask } from "./generic-task-handoff";
import type { AppTool, ServerContext } from "./server-context";

vi.mock("../subscription-publisher", () => ({
	publishMcpTaskNotification: vi.fn(),
}));

it("persists caller identity without credentials or ingress permissions during task handoff", async () => {
	const sqlite = createMigratedSqlite();
	try {
		const env = { DB: createD1Facade(sqlite, { maxBoundParams: 100 }) };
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
		await startGenericTask(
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

		const [row] = await createDbClient(env.DB).select().from(mcpTasks);
		expect(row?.inputRequests?.caller).toEqual(identity);
		expect(JSON.stringify(row?.inputRequests)).not.toMatch(
			/token|bearer|authorization|test-only/i,
		);
	} finally {
		sqlite.close();
	}
});
