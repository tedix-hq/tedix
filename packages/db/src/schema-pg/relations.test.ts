import { expect, it } from "vite-plus/test";
import * as schema from "./core";
import { createPGliteFacade } from "../test/pglite-facade";
import { pgTableDdl } from "../test/pg-schema-ddl";

it("loads nested to-many and reverse to-one relationships through the pg facade", async () => {
	const { db, engine, close } = await createPGliteFacade();
	try {
		for (const table of [schema.organizations, schema.organizationMembers])
			for (const ddl of pgTableDdl(table)) await engine.exec(ddl);
		await engine.exec(
			"INSERT INTO organizations(id,name,slug) VALUES ('org','Org','org'),('other','Other','other'); INSERT INTO organization_members(id,organization_id,descope_user_id,email) VALUES ('member','org','person','person@example.test'),('foreign','other','someone','other@example.test')",
		);
		const org = await db.query.organizations.findFirst({
			where: { id: "org" },
			columns: { id: true },
			with: {
				members: {
					columns: { id: true },
					with: { organization: { columns: { id: true } } },
				},
			},
		});
		expect(org).toEqual({
			id: "org",
			members: [{ id: "member", organization: { id: "org" } }],
		});
	} finally {
		await close();
	}
});
