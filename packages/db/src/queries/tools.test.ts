import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { appTools } from "../schema/tools";
import { apps } from "../schema/apps";
import { findWorkspaceConnectionTool } from "./tools/discovery";

const APP_ID = "5eed0020-0000-4000-8000-000000000020";
const OTHER_APP_ID = "11111111-1111-4111-8111-111111111111";

describe("findWorkspaceConnectionTool", () => {
	it("scopes exact names to the tenant and connection route and refuses ambiguity", async () => {
		const { db, close } = await createMigratedPostgres();
		onTestFinished(close);
		await db
			.insert(coreTable(db, organizations))
			.values(["org-1", "org-2"].map((id) => ({ id, name: id, slug: id })));
		const metadata = {
			mcpConfig: {
				connectionProviderId: "fictional-calendar",
				connectionInstanceId: "account-1",
				connectionScope: "tenant" as const,
			},
		};
		await db.insert(coreTable(db, apps)).values([
			{
				id: APP_ID,
				organizationId: "org-1",
				name: "Calendar reader",
				slug: "calendar-reader",
				metadata,
			},
			{
				id: OTHER_APP_ID,
				organizationId: "org-2",
				name: "Other reader",
				slug: "other-reader",
				metadata,
			},
		]);
		await db.insert(coreTable(db, appTools)).values([
			{
				id: "tool-1",
				appId: APP_ID,
				toolId: "list_events",
				title: "List events",
				toolTypeId: "rpc",
			},
			{
				id: "tool-2",
				appId: OTHER_APP_ID,
				toolId: "list_events",
				title: "List events",
				toolTypeId: "rpc",
			},
		]);
		const input = {
			organizationId: "org-1",
			toolName: "list_events",
			providerId: "fictional-calendar",
			connectionInstanceId: "account-1",
			connectionScope: "tenant" as const,
		};
		expect(await findWorkspaceConnectionTool(db, input)).toEqual({
			appId: APP_ID,
			toolId: "list_events",
		});
		for (const change of [
			{ organizationId: "org-3" },
			{ toolName: "missing" },
			{ providerId: "other" },
			{ connectionInstanceId: "other" },
			{ connectionScope: "user" as const },
		])
			expect(
				await findWorkspaceConnectionTool(db, { ...input, ...change }),
			).toBeUndefined();
		await db.insert(coreTable(db, apps)).values({
			id: "duplicate-app",
			organizationId: "org-1",
			name: "Duplicate reader",
			slug: "duplicate-reader",
			metadata,
		});
		await db.insert(coreTable(db, appTools)).values({
			id: "duplicate-tool",
			title: "List events",
			appId: "duplicate-app",
			toolId: "list_events",
			toolTypeId: "rpc",
		});
		expect(await findWorkspaceConnectionTool(db, input)).toBeUndefined();
	});
});
