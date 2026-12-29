import { expect, it, onTestFinished } from "vite-plus/test";
import { appCatalog, apps, organizations } from "../schema-pg/tables/access";
import { appTools } from "../schema-pg/tables/apps";
import { connectionInstances } from "../schema-pg/tables/connections";
import { createMigratedPostgres } from "../test/test-postgres";
import { createPersonalConnections } from "./personal-connection-records";
import { createSharedConnections } from "./shared-connection-records";
import { readConnectionProviderVisibility } from "./visible-connection-providers";

it("shows gallery providers and those with an account, not other organizations' ones", async () => {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	await db.insert(organizations).values([
		{ id: "org-a", name: "Org A", slug: "org-a" },
		{ id: "org-b", name: "Org B", slug: "org-b" },
	]);
	const listing = (id: string, isDiscoverable: boolean) => ({
		id,
		name: id,
		connectorType: "MCP" as const,
		baseUrl: `https://${id}.example/mcp`,
		developerType: "THIRD_PARTY" as const,
		status: "ENABLED" as const,
		reviewStatus: "RELEASED" as const,
		isDiscoverable,
		lastSyncedAt: "2026-01-01T00:00:00Z",
	});
	await db
		.insert(appCatalog)
		.values([listing("listed", true), listing("unlisted", false)]);
	const app = (
		id: string,
		catalogAppId: string,
		connectionProviderId?: string,
	) => ({
		id,
		organizationId: "org-b",
		name: id,
		slug: id,
		catalogAppId,
		metadata: { mcpConfig: { connectionProviderId } },
	});
	await db
		.insert(apps)
		.values([
			app("listed-app", "listed", "gallery-app"),
			app("unlisted-app", "unlisted", "org-b-only"),
		]);
	await db.insert(appTools).values({
		id: "listed-tool",
		appId: "listed-app",
		toolId: "read",
		toolTypeId: "external",
		title: "Read",
		inputSchema: { type: "object", properties: {} },
		config: { auth: { type: "connection", connectionId: "gallery-tool" } },
	});
	const account = (id: string, owner: object) => ({
		id,
		providerId: id,
		label: id,
		tokenIds: ["token"],
		createdAt: "2026-01-01T00:00:00Z",
		updatedAt: "2026-01-01T00:00:00Z",
		...owner,
	});
	await db
		.insert(connectionInstances)
		.values([
			account("named-a", { ownerUserId: "admin", organizationId: "org-a" }),
			account("named-b", { ownerUserId: "admin", organizationId: "org-b" }),
			account("named-person", { ownerUserId: "person" }),
		] as (typeof connectionInstances.$inferInsert)[]);
	await createSharedConnections(db, "org-a", ["shared-a"]);
	await createSharedConnections(db, "org-b", ["shared-b"]);
	await createPersonalConnections(db, "person", [
		"sign-in",
		"org-a:key-a",
		"org-b:key-b",
	]);

	const visible = async (userId?: string) => {
		const isVisible = await readConnectionProviderVisibility(db, {
			organizationId: "org-a",
			userId,
		});
		return [
			"gallery-app",
			"gallery-tool",
			"named-a",
			"shared-a",
			"named-person",
			"sign-in",
			"key-a",
			"org-b-only",
			"named-b",
			"shared-b",
			"key-b",
		].filter(isVisible);
	};
	const organization = ["gallery-app", "gallery-tool", "named-a", "shared-a"];
	expect(await visible()).toEqual(organization);
	expect(await visible("person")).toEqual([
		...organization,
		"named-person",
		"sign-in",
		"key-a",
	]);
});
