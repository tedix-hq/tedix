import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../test/core-postgres";
import { createRouterClient } from "@orpc/server";
import { expect, it } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { projectsContractRouter } from "./projects";

it("returns CONFLICT when a project key already exists in the organization", async () => {
	const core = await migratedCoreFixture();
	const orgId = "20000000-0000-4000-8000-000000000001";
	await seedCoreOrganizations(core.db, orgId);
	const context = {
		authType: "user",
		db: core.db,
		env: { ENVIRONMENT: "test" },
		headers: new Headers(),
		organizationId: orgId,
		url: new URL("https://api.tedix.test/rpc/projects"),
		user: { sub: "ada", permissions: ["tedis:update"], roles: [] },
	} as unknown as BaseContext;
	const client = createRouterClient(projectsContractRouter, { context });
	await client.create({ key: "ORCHARD", name: "Orchard" });

	await expect(
		client.create({ key: "ORCHARD", name: "Another orchard" }),
	).rejects.toMatchObject({ code: "CONFLICT" });

	// A lost answer, then the same send again: under this or another short code.
	const keyed = { key: "ALMOND", name: "Almond", idempotencyKey: "lost" };
	const [first, together] = await Promise.all([
		client.create(keyed),
		client.create(keyed),
	]);
	const again = await client.create({ ...keyed, key: "ALMOND-2" });
	expect([together.id, again.id]).toEqual([first.id, first.id]);
});
