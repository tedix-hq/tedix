import { expect, it, onTestFinished } from "vite-plus/test";
import { apps, organizations } from "../schema-pg/tables/access";
import { appTools } from "../schema-pg/tables/apps";
import { createMigratedPostgres } from "../test/test-postgres";
import type { NewAppTool } from "../schema/tools";
import { listComposerToolsForOrganization } from "./tools/discovery";

it("offers only enabled, explicit composer tools from this tenant", async () => {
	const { db, close } = await createMigratedPostgres();
	onTestFinished(close);
	await db
		.insert(organizations)
		.values(["org-one", "org-two"].map((id) => ({ id, name: id, slug: id })));
	for (const [id, organizationId, visibility] of [
		["sample", "org-one", "public"],
		["foreign", "org-two", "public"],
		["disabled", "org-one", "disabled"],
	] as const) {
		await db
			.insert(apps)
			.values({ id, organizationId, visibility, name: id, slug: id });
	}
	const rows: Array<
		Pick<NewAppTool, "id" | "appId" | "config"> &
			Partial<Pick<NewAppTool, "enabled" | "visibility">>
	> = [
		{ id: "write", appId: "sample", config: { composer: true } },
		{ id: "unmarked", appId: "sample", config: {} },
		{ id: "false", appId: "sample", config: { composer: false } },
		{ id: "string", appId: "sample", config: { composer: "true" } },
		{
			id: "off",
			appId: "sample",
			config: { composer: true },
			enabled: false,
		},
		{
			id: "private",
			appId: "sample",
			config: { composer: true },
			visibility: "private",
		},
		{ id: "foreign", appId: "foreign", config: { composer: true } },
		{ id: "disabled", appId: "disabled", config: { composer: true } },
	];
	for (const row of rows) {
		await db.insert(appTools).values([
			{
				toolId: row.id === "write" ? "send_message" : row.id,
				title: "Send",
				toolTypeId: "rpc",
				visibility: "public",
				...row,
			},
		]);
	}
	expect(await listComposerToolsForOrganization(db, "org-one")).toEqual([
		{
			appSlug: "sample",
			toolId: "send_message",
			title: "Send",
			description: null,
		},
	]);
});
