import { sql } from "drizzle-orm";
import { expect, it } from "vite-plus/test";
import { createMigratedPostgres } from "./test-postgres";
import { organizations } from "../schema-pg/tables/access";

it("gives each Postgres fixture its own database and rolls back a failed batch whole", async () => {
	const [first, second] = await Promise.all([
		createMigratedPostgres(),
		createMigratedPostgres(),
	]);
	try {
		await first.db
			.insert(organizations)
			.values({ id: "a", name: "A", slug: "a" });
		await expect(
			first.db.batch([
				first.db
					.insert(organizations)
					.values({ id: "b", name: "B", slug: "b" }),
				first.db.run(sql`select 1 / 0`),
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

it("rejects an intercepted batch without writing and observes the next write once", async () => {
	let recoveryObservations = 0;
	const { db, engine, close } = await createMigratedPostgres(
		(_query, params) => {
			if (params[0] === "reject")
				throw new Error("injected batch write failure");
			if (params[0] === "after") recoveryObservations++;
		},
	);
	try {
		const insert = (id: string) =>
			db.insert(organizations).values({ id, name: id, slug: id });
		await expect(
			db.batch([insert("partial"), insert("reject")]),
		).rejects.toThrow();
		await db.batch([insert("after")]);
		expect(recoveryObservations).toBe(1);
		expect((await engine.query("SELECT id FROM organizations")).rows).toEqual([
			{ id: "after" },
		]);
	} finally {
		await close();
	}
});
