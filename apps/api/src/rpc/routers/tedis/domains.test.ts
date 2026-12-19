import { createRouterClient } from "@orpc/server";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import {
	policyPacks,
	runtimeProfiles,
	workspaceTemplateSets,
} from "@tedix/db/schema/control-plane";
import { organizations } from "@tedix/db/schema/organizations";
import { tediCustomDomains } from "@tedix/db/schema/tedi-custom-domains";
import { tedis } from "@tedix/db/schema/tedis";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import type { BaseContext } from "../../orpc";

vi.mock("./helpers", async (original) => ({
	...(await original<Record<string, unknown>>()),
	requireTediAccess: async () => ({}),
}));

import { addCustomDomainProcedure } from "./domains";

const tediA = "11111111-1111-4111-8111-111111111111";
const tediB = "22222222-2222-4222-8222-222222222222";

async function setup() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(
		schemaDdl(
			organizations,
			runtimeProfiles,
			policyPacks,
			workspaceTemplateSets,
			tedis,
			tediCustomDomains,
		),
	);
	const db = createDbClient(createD1Facade(sqlite));
	await db.insert(organizations).values([
		{ id: "org-1", name: "One", slug: "one" },
		{ id: "org-2", name: "Two", slug: "two" },
	]);
	await db.insert(tedis).values([
		{ id: tediA, organizationId: "org-1", name: "A", slug: "a" },
		{ id: tediB, organizationId: "org-2", name: "B", slug: "b" },
	]);
	const context = {
		authType: "user",
		db,
		env: {},
		headers: new Headers(),
		organizationId: "org-1",
		user: {
			sub: "caller",
			permissions: ["tedis:update", "apps:write"],
			roles: [],
		},
	} as unknown as BaseContext;
	return createRouterClient({ add: addCustomDomainProcedure }, { context });
}

describe("addCustomDomain", () => {
	it("returns CONFLICT when another tedi already holds the hostname", async () => {
		const client = await setup();
		await client.add({ tediId: tediA, hostname: "ai.acme.com" });

		const error = await client
			.add({ tediId: tediB, hostname: "AI.acme.com" })
			.catch((e: unknown) => e);

		expect(error).toMatchObject({
			code: "CONFLICT",
			message: "Domain is already in use",
		});
		expect(JSON.stringify(error)).not.toContain(tediA);
	});

	it("returns CONFLICT when the same tedi adds the hostname twice", async () => {
		const client = await setup();
		await client.add({ tediId: tediA, hostname: "ai.acme.com" });

		await expect(
			client.add({ tediId: tediA, hostname: "ai.acme.com" }),
		).rejects.toMatchObject({ code: "CONFLICT" });
	});
});
