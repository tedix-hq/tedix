import { expect, it } from "vite-plus/test";
import { organizations } from "../schema-pg/tables/access";
import { pgTableDdl } from "../test/pg-schema-ddl";
import { createTestPostgres } from "../test/test-postgres";
import {
	createSharedConnections,
	listOrganizationsWithoutSharedConnections,
	readSharedConnections,
	updateSharedConnections,
} from "./shared-connection-records";

it("keeps one organization's connected shared accounts without a partial first record", async () => {
	const { db, engine, close } = await createTestPostgres();
	try {
		for (const ddl of pgTableDdl(organizations)) await engine.exec(ddl);
		await engine.exec(`
			INSERT INTO organizations (id, name, slug, descope_tenant_id, metadata) VALUES
				('test', 'Test', 'test', 't1', '{"otherSetting":true}'),
				('neighbor', 'Neighbor', 'neighbor', 't2', NULL),
				('retired', 'Retired', 'retired', 't3', '{"retiredAt":"2026-12-01"}');
		`);
		// A connect before the first full check must not hide the other accounts.
		await updateSharedConnections(db, "test", { connected: ["notion"] });
		expect(await readSharedConnections(db, "test")).toBeNull();

		await createSharedConnections(db, "test", ["github", "notion"]);
		await updateSharedConnections(db, "test", {
			connected: ["notion", "slack"],
			disconnected: ["github"],
		});
		// A slow first check cannot replace the newer record.
		await createSharedConnections(db, "test", ["github"]);
		expect(await readSharedConnections(db, "test")).toEqual(
			new Set(["notion", "slack"]),
		);
		const { rows } = await engine.query<{ metadata: unknown }>(
			"SELECT metadata FROM organizations WHERE id = 'test'",
		);
		expect(rows[0]?.metadata).toEqual({
			otherSetting: true,
			sharedConnections: ["notion", "slack"],
		});
		expect(await listOrganizationsWithoutSharedConnections(db, 10)).toEqual([
			"neighbor",
		]);
	} finally {
		await close();
	}
});
