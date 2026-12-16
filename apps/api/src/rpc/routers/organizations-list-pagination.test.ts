import { createRouterClient } from "@orpc/server";
import { createDbClient } from "@tedix/db/client";
import { organizations } from "@tedix/db/schema/organizations";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { describe, expect, it } from "vite-plus/test";
import { bindTestContexts } from "../test-context";
import { organizationsContractRouter } from "./organizations";

const { userContext } = bindTestContexts({
	url: "https://api.tedix.test/rpc/organizations",
});

const ACTIVE = 120;
const RETIRED = 5;

async function setup() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const db = createDbClient(createD1Facade(sqlite));
	const createdAt = "2026-10-20T12:00:00.000Z";
	const rows = Array.from({ length: ACTIVE + RETIRED }, (_, i) => ({
		id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
		name: `Org ${i}`,
		slug: `org-${i}`,
		createdAt,
		updatedAt: createdAt,
		metadata: i >= ACTIVE ? { retiredAt: createdAt } : null,
	}));
	for (let i = 0; i < rows.length; i += 10) {
		await db.insert(organizations).values(rows.slice(i, i + 10));
	}
	return createRouterClient(organizationsContractRouter, {
		context: userContext({ db, roles: ["platform-admin"] }),
	});
}

describe("organizations.list pagination", () => {
	it("reports the active total and whether another page follows", async () => {
		const client = await setup();

		const first = await client.list({ limit: 50, offset: 0 });
		expect(first.data).toHaveLength(50);
		expect(first.pagination).toEqual({
			limit: 50,
			offset: 0,
			total: ACTIVE,
			hasMore: true,
		});

		const last = await client.list({ limit: 50, offset: 100 });
		expect(last.data).toHaveLength(20);
		expect(last.pagination).toEqual({
			limit: 50,
			offset: 100,
			total: ACTIVE,
			hasMore: false,
		});
	});
});
