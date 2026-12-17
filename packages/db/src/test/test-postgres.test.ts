import { sql } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { createMigratedStore } from "./migrated-stores";

it("gives each Postgres fixture its own database and rolls back a failed batch whole", async () => {
	const [first, second] = await Promise.all([
		createMigratedStore("postgres"),
		createMigratedStore("postgres"),
	]);
	try {
		const orgs = coreTable(first.db, organizations);
		await first.db.insert(orgs).values({ id: "a", name: "A", slug: "a" });
		await expect(
			first.db.batch([
				first.db.insert(orgs).values({ id: "b", name: "B", slug: "b" }),
				first.db.run(sql`select 1 / 0`),
				first.db.insert(orgs).values({ id: "c", name: "C", slug: "c" }),
			]),
		).rejects.toMatchObject({ code: "22012" });
		expect(
			(
				await first.engine!.query<{ id: string }>(
					"SELECT id FROM organizations",
				)
			).rows,
		).toEqual([{ id: "a" }]);
		expect(
			(await second.engine!.query("SELECT id FROM organizations")).rows,
		).toEqual([]);
	} finally {
		await Promise.all([first.close(), second.close()]);
	}
});
