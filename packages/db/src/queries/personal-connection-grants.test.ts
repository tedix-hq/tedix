import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { users } from "../schema/users";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	getPersonalConnectionConsumerGrants,
	setPersonalConnectionConsumerGrants,
} from "./personal-connection-grants";

describe("personal connection grants", () => {
	let db: DbClient;
	let close: () => void | Promise<void>;
	beforeAll(async () => {
		const fixture = await createMigratedPostgres();
		db = fixture.db;
		close = fixture.close;
		await db.insert(coreTable(db, users)).values([
			{
				id: "owner",
				email: "owner@example.test",
				metadata: { theme: "dark" },
			},
			{ id: "other", email: "other@example.test" },
		]);
	}, 30_000);
	afterAll(async () => {
		await close?.();
	});

	it("preserves sibling metadata and isolates encoded organization, account and owner keys", async () => {
		const provider = 'https://provider.example/"quoted"';
		const org = "org.with.dot/one";
		const denied = { mode: "selected" as const, tediIds: [], skills: [] };
		expect(
			await getPersonalConnectionConsumerGrants(db, "owner", org, provider),
		).toEqual(denied);
		await setPersonalConnectionConsumerGrants(
			db,
			"owner",
			org,
			provider,
			{ mode: "all" },
			"account/one",
		);
		expect(
			await getPersonalConnectionConsumerGrants(
				db,
				"owner",
				org,
				provider,
				"account/one",
			),
		).toEqual({ mode: "all" });
		for (const [ownerId, organizationId, providerId, accountId] of [
			["owner", org, provider, "account/two"],
			["owner", "other-org", provider, "account/one"],
			["other", org, provider, "account/one"],
		] as const)
			expect(
				await getPersonalConnectionConsumerGrants(
					db,
					ownerId,
					organizationId,
					providerId,
					accountId,
				),
			).toEqual(denied);
		await setPersonalConnectionConsumerGrants(
			db,
			"owner",
			"other-org",
			provider,
			denied,
			"account/one",
		);
		expect(
			await getPersonalConnectionConsumerGrants(
				db,
				"owner",
				org,
				provider,
				"account/one",
			),
		).toEqual({ mode: "all" });
		const table = coreTable(db, users);
		const [owner] = await db.select().from(table).where(eq(table.id, "owner"));
		expect(owner?.metadata?.theme).toBe("dark");
		await setPersonalConnectionConsumerGrants(
			db,
			"other",
			org,
			provider,
			denied,
		);
		expect(
			await getPersonalConnectionConsumerGrants(db, "other", org, provider),
		).toEqual(denied);
		await expect(
			getPersonalConnectionConsumerGrants(db, "missing", org, provider),
		).rejects.toThrow("Connection owner not found");
	});
});
