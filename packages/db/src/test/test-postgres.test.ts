import { sql } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { coreTable } from "../core-store/client";
import { organizations } from "../schema/organizations";
import { createMigratedPostgres } from "./test-postgres";

it("gives each Postgres fixture its own database and rolls back a failed batch whole", async () => {
	const [first, second] = await Promise.all([
		createMigratedPostgres(),
		createMigratedPostgres(),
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
			(await first.engine.query<{ id: string }>("SELECT id FROM organizations"))
				.rows,
		).toEqual([{ id: "a" }]);
		expect(
			(await second.engine.query("SELECT id FROM organizations")).rows,
		).toEqual([]);
	} finally {
		await Promise.all([first.close(), second.close()]);
	}
});

it("intercepts each batch statement once before dispatch", async () => {
	const failure = new Error("injected batch write failure");
	const observed: unknown[] = [];
	const { db, pg, close } = await createMigratedPostgres((query, params) => {
		if (!query.startsWith('insert into "organizations"')) return;
		observed.push(params[0]);
		if (params[0] === "reject") throw failure;
	});
	try {
		const orgs = coreTable(db, organizations);
		const insert = (id: string) =>
			db.insert(orgs).values({ id, name: id, slug: id });
		await db.batch([insert("accepted")]);
		await expect(db.batch([insert("partial"), insert("reject")])).rejects.toBe(
			failure,
		);
		await db.batch([insert("after")]);
		expect(observed).toEqual(["accepted", "partial", "reject", "after"]);
		expect(
			(await pg.query.organizations.findMany()).map(({ id }) => id).sort(),
		).toEqual(["accepted", "after"]);
	} finally {
		await close();
	}
});
