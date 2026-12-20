import {
	createMigratedPostgres,
	createPostgresSessionStore,
	type PostgresTestEngine,
} from "../test/test-postgres";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	createAppConfigVersion,
	listAppConfigVersions,
} from "./app-config-versions";

async function fixture() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(
		"INSERT INTO organizations (id, name, slug) VALUES ('org', 'Example', 'example');" +
			"INSERT INTO apps (id, organization_id, name, slug) VALUES ('app-a', 'org', 'App A', 'app-a'), ('app-b', 'org', 'App B', 'app-b');",
	);
	return fixture;
}
async function counter(engine: PostgresTestEngine, appId = "app-a") {
	const {
		rows: [row],
	} = await engine.query<{ latest_config_version: number }>(
		"SELECT latest_config_version::int FROM apps WHERE id = $1",
		[appId],
	);
	return row?.latest_config_version;
}
describe("createAppConfigVersion on Postgres", () => {
	it.each([
		{ stored: 3, latest: 9, expected: 10 },
		{ stored: 9, latest: 3, expected: 10 },
	])(
		"allocates above stored=$stored and counter=$latest",
		async ({ stored, latest, expected }) => {
			const { db, engine } = await fixture();
			await engine.query(
				"INSERT INTO app_config_versions (id, app_id, version, config) VALUES ('existing', 'app-a', $1, '{}')",
				[stored],
			);
			await engine.query(
				"UPDATE apps SET latest_config_version = $1 WHERE id = 'app-a'",
				[latest],
			);
			const row = await createAppConfigVersion(db, {
				appId: "app-a",
				config: {},
			});
			expect(row.version).toBe(expected);
			expect(await counter(engine)).toBe(expected);
		},
	);

	it("keeps version allocation isolated between apps", async () => {
		const { db, engine } = await fixture();
		await engine.exec(
			"UPDATE apps SET latest_config_version = 40 WHERE id = 'app-b'",
		);
		const rows = await Promise.all([
			createAppConfigVersion(db, { appId: "app-a", config: "a" }),
			createAppConfigVersion(db, { appId: "app-b", config: "b" }),
		]);
		expect(rows.map((row) => row.version)).toEqual([1, 41]);
		expect(await counter(engine, "app-a")).toBe(1);
		expect(await counter(engine, "app-b")).toBe(41);
	});

	it("interleaves two creators and returns distinct increasing versions and identities", async () => {
		const { db, engine, url } = await fixture();
		const other = await createPostgresSessionStore(url);
		onTestFinished(other.close);
		const results = await Promise.allSettled([
			createAppConfigVersion(db, {
				appId: "app-a",
				config: { caller: "first" },
			}),
			createAppConfigVersion(other.db, {
				appId: "app-a",
				config: { caller: "second" },
			}),
		]);
		expect(results.map((result) => result.status)).toEqual([
			"fulfilled",
			"fulfilled",
		]);
		const rows = results.map((result) => {
			if (result.status === "rejected") throw result.reason;
			return result.value;
		});
		expect(rows.map((row) => row.version).sort((a, b) => a - b)).toEqual([
			1, 2,
		]);
		expect(new Set(rows.map((row) => row.id)).size).toBe(2);
		expect(rows.map((row) => row.config)).toEqual([
			{ caller: "first" },
			{ caller: "second" },
		]);
		expect(await listAppConfigVersions(db, "app-a")).toEqual(
			[...rows].sort((a, b) => b.version - a.version),
		);
		expect(await counter(engine)).toBe(2);
	});

	it("returns only the newest versions up to the limit", async () => {
		const { db } = await fixture();
		for (let i = 0; i < 5; i++)
			await createAppConfigVersion(db, { appId: "app-a", config: { i } });
		const rows = await listAppConfigVersions(db, "app-a", { limit: 3 });
		expect(rows.map((row) => row.version)).toEqual([5, 4, 3]);
	});

	it("rejects a missing app without creating a draft or changing another app", async () => {
		const { db, engine } = await fixture();
		await expect(
			createAppConfigVersion(db, { appId: "missing", config: {} }),
		).rejects.toThrow();
		expect(await listAppConfigVersions(db, "missing")).toEqual([]);
		expect(await counter(engine)).toBe(0);
	});

	it.each(["insert", "counter"])(
		"rolls back the entire draft when %s fails",
		async (failure) => {
			const { db, engine } = await fixture();
			const existing = await createAppConfigVersion(db, {
				appId: "app-a",
				config: { original: true },
			});
			const readApp = () =>
				engine.query("SELECT * FROM apps WHERE id = 'app-a'");
			const before = await readApp();
			await engine.exec(
				"CREATE FUNCTION fail_draft() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected draft failure'; END; $$",
			);
			const table = failure === "counter" ? "apps" : "app_config_versions";
			const operation =
				failure === "counter" ? "UPDATE OF latest_config_version" : "INSERT";
			await engine.exec(
				"CREATE TRIGGER fail_draft BEFORE " +
					operation +
					" ON " +
					table +
					" FOR EACH ROW EXECUTE FUNCTION fail_draft()",
			);
			await expect(
				createAppConfigVersion(db, {
					appId: "app-a",
					config: { failed: true },
				}),
			).rejects.toThrow();
			expect(await listAppConfigVersions(db, "app-a")).toEqual([existing]);
			expect(await readApp()).toEqual(before);
			await engine.exec("DROP TRIGGER fail_draft ON " + table);
			expect(
				(await createAppConfigVersion(db, { appId: "app-a", config: {} }))
					.version,
			).toBe(2);
		},
	);
});
