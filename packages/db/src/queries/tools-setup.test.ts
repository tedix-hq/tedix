import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { apps } from "../schema/apps";
import { appTools } from "../schema/tools";
import { listSetupToolsForOrganization } from "./tools/discovery";

describe("setup tool inventory", () => {
	it("reads tools across every tenant app, including disabled ones, without foreign tools", async () => {
		const { db, close } = await createMigratedPostgres();
		onTestFinished(close);
		await db
			.insert(coreTable(db, organizations))
			.values(
				["org-one", "other-org"].map((id) => ({ id, name: id, slug: id })),
			);
		for (let i = 0; i < 55; i++) {
			await db.insert(coreTable(db, apps)).values({
				id: `app-${i}`,
				organizationId: i === 54 ? "other-org" : "org-one",
				name: `App ${i}`,
				slug: `app-${i}`,
			});
			await db.insert(coreTable(db, appTools)).values({
				id: `tool-${i}`,
				appId: `app-${i}`,
				toolId: "read_data",
				title: "Read data",
				toolTypeId: "rpc",
				enabled: i !== 53,
				config: { auth: { type: "connection", connectionId: "data" } },
			});
		}
		const rows = await listSetupToolsForOrganization(db, "org-one");
		expect(rows).toHaveLength(54);
		expect(rows.some((r) => r.id === "tool-54")).toBe(false);
		expect(rows.find((r) => r.id === "tool-53")?.enabled).toBe(false);
		expect(rows[0]?.config).toEqual({
			auth: { type: "connection", connectionId: "data" },
		});
	});
});
