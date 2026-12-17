import { DatabaseSync } from "node:sqlite";
import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { projects } from "@tedix/db/schema/projects";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { expect, it } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { projectsContractRouter } from "./projects";

it("returns CONFLICT when a project key already exists in the organization", async () => {
	const sqlite = new DatabaseSync(":memory:");
	try {
		sqlite.exec(
			"CREATE TABLE organizations (id TEXT PRIMARY KEY); CREATE TABLE tedis (id TEXT PRIMARY KEY); CREATE TABLE tedi_objectives (id TEXT PRIMARY KEY);",
		);
		sqlite.exec(schemaDdl(projects));
		const orgId = "20000000-0000-4000-8000-000000000001";
		sqlite.prepare("INSERT INTO organizations VALUES (?)").run(orgId);
		const context = {
			authType: "user",
			db: createDbClient(createD1Facade(sqlite)),
			env: { ENVIRONMENT: "test" },
			headers: new Headers(),
			organizationId: orgId,
			url: new URL("https://api.tedix.test/rpc/projects"),
			user: { sub: "ada", permissions: ["tedis:update"], roles: [] },
		} as BaseContext;
		const client = createRouterClient(projectsContractRouter, { context });
		await client.create({ key: "ORCHARD", name: "Orchard" });

		await expect(
			client.create({ key: "ORCHARD", name: "Another orchard" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	} finally {
		sqlite.close();
	}
});
