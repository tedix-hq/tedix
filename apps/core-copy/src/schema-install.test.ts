import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import postgres from "postgres";
import {
	startLocalPostgres,
	type LocalPostgres,
} from "@tedix/db/test/local-postgres";
import { createIsolatedDatabase } from "@tedix/db/test/test-postgres";
import { LAST_CORE_D1_MIGRATION } from "../../../scripts/lib/local-core-postgres.ts";
import { carryLocalD1Forward } from "../scripts/carry-local-d1-forward.ts";
import { applySchema } from "./schema-apply.ts";
import { CORE_COPY_MIGRATIONS } from "./migrations.generated.ts";
import { DEFERRED_BUNDLED_MIGRATIONS } from "./schema-rollout.ts";

// Real Postgres: TEST_POSTGRES_URL, or a disposable Docker server for this file.
let server: LocalPostgres | null = null;
let serverUrl: string;
beforeAll(async () => {
	if (process.env.TEST_POSTGRES_URL) serverUrl = process.env.TEST_POSTGRES_URL;
	else {
		server = await startLocalPostgres({
			container: `tedix-core-copy-test-${process.pid}`,
			settings: ["fsync=off"],
		});
		serverUrl = server.url;
	}
}, 120_000);
afterAll(() => server?.stop({ remove: true }));

async function withDatabase(
	run: (
		sql: postgres.Sql,
		query: Parameters<typeof applySchema>[0],
		url: string,
	) => unknown,
) {
	const database = await createIsolatedDatabase(serverUrl);
	const sql = postgres(database.url, { max: 1, onnotice: () => {} });
	try {
		await run(
			sql,
			async (text, params) => ({
				rows: [
					...(await sql.unsafe(text, (params ?? []) as never[])),
				] as Record<string, unknown>[],
			}),
			database.url,
		);
	} finally {
		await sql.end();
		await database.drop();
	}
}

const deferredIn = (migrations: readonly { name: string }[]) =>
	migrations
		.map(({ name }) => name)
		.filter((name) => name in DEFERRED_BUNDLED_MIGRATIONS);

test("installs an empty database, and a second start applies nothing", async () => {
	await withDatabase(async (sql, query) => {
		const allowDeferred = deferredIn(CORE_COPY_MIGRATIONS);
		const first = await applySchema(query, { allowDeferred });
		expect(first.applied).toHaveLength(CORE_COPY_MIGRATIONS.length);
		const again = await applySchema(query, { allowDeferred });
		expect(again.applied).toEqual([]);
		const [{ n }] =
			await sql`SELECT count(*)::int AS n FROM core_copy_migrations`;
		expect(n).toBe(CORE_COPY_MIGRATIONS.length);
	});
}, 180_000);

test("upgrades a populated database from an older release without losing rows", async () => {
	await withDatabase(async (sql, query) => {
		// An installation that stopped 15 migrations ago.
		const older = CORE_COPY_MIGRATIONS.slice(0, -15);
		await applySchema(query, {
			migrations: older,
			allowDeferred: deferredIn(older),
		});
		await sql`INSERT INTO organizations (id, name, slug) VALUES ('org_upgrade', 'Upgrade Cooperative', 'upgrade-cooperative')`;
		await sql`INSERT INTO projects (id, org_id, key, name, created_at)
			VALUES ('project_upgrade', 'org_upgrade', 'UP', 'Upgrade', '2026-12-01T00:00:00.000Z')`;
		await sql`INSERT INTO work_items (id, org_id, project_id, title, created_at, admission_spec_revision)
			VALUES ('old_work', 'org_upgrade', 'project_upgrade', 'Imported', '2026-12-01T00:00:00.000Z', 'rev-import')`;

		// The production upgrade order: regular migrations, then held ones by name.
		const regular = await applySchema(query, { regularOnly: true });
		const held = deferredIn(CORE_COPY_MIGRATIONS.slice(-15));
		expect(regular.applied).toHaveLength(15 - held.length);
		await sql`INSERT INTO work_items (id, org_id, title, created_at, admission_spec_revision)
			VALUES ('pre_enforcement', 'org_upgrade', 'Before enforcement', '2026-12-01T00:00:00.000Z', 'rev-before')`;
		if (held.length) await applySchema(query, { deferredOnly: held });
		expect((await applySchema(query, {})).applied).toEqual([]);
		expect(
			await sql`SELECT column_default FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'work_items'
            AND column_name = 'admission_spec_revision'`,
		).toEqual([{ column_default: null }]);
		await expect(
			sql`UPDATE work_items SET admission_spec_revision = 'legacy' WHERE id = 'old_work'`,
		).rejects.toThrow("work_items_valid_admission_revision");

		expect(
			await sql`UPDATE work_items SET title = 'Edited' WHERE id = 'old_work' RETURNING admission_spec_revision`,
		).toEqual([{ admission_spec_revision: "rev-import" }]);
		expect(
			await sql`SELECT p.key, o.slug FROM projects p JOIN organizations o ON o.id = p.org_id`,
		).toEqual([{ key: "UP", slug: "upgrade-cooperative" }]);
	});
}, 180_000);

test("carries every row of a local D1 store into the current schema, or refuses", async () => {
	const directory = mkdtempSync(join(tmpdir(), "tedix-carry-forward-"));
	const file = join(directory, "core.sqlite");
	try {
		const migrations = join(
			import.meta.dirname,
			"../../../packages/db/drizzle",
		);
		const d1 = new DatabaseSync(file);
		d1.exec("PRAGMA journal_mode = MEMORY; PRAGMA synchronous = OFF");
		for (const name of readdirSync(migrations).sort())
			if (`${name}/migration.sql` <= LAST_CORE_D1_MIGRATION)
				d1.exec(readFileSync(join(migrations, name, "migration.sql"), "utf8"));
		d1.exec(`INSERT INTO organizations (id, name, slug) VALUES ('org_carry', 'Carry Cooperative', 'carry');
			INSERT INTO os_workspaces (id, organization_id, name, description, created_by_kind, created_by_id)
				VALUES ('ws_carry', 'org_carry', 'Supplier review', 'Café notes', 'user', 'person');
			INSERT INTO projects (id, org_id, key, name, created_at)
				VALUES ('project_carry', 'org_carry', 'CA', 'Carry', '2026-12-01T00:00:00.000Z');
			INSERT INTO work_items (id, org_id, project_id, title, created_at, admission_spec_revision)
				VALUES ('work_carry', 'org_carry', 'project_carry', 'Check prices', '2026-12-01T00:00:00.000Z', 'rev-carry');
			INSERT INTO work_events (sequence, id, org_id, work_item_id, event_type, actor_type, actor_id, payload, occurred_at)
				VALUES (7, 'event_carry', 'org_carry', 'work_carry', 'work.commented', 'user', 'person', '{"body":"Café"}', '2026-12-01T00:00:00.000Z');`);

		await withDatabase(async (sql, query, url) => {
			await carryLocalD1Forward(file, url);
			expect(
				await sql`SELECT w.title, p.key, s.name, s.description
					FROM work_items w JOIN projects p ON p.id = w.project_id
					JOIN os_workspaces s ON s.organization_id = p.org_id`,
			).toEqual([
				{
					title: "Check prices",
					key: "CA",
					name: "Supplier review",
					description: "Café notes",
				},
			]);
			await sql`INSERT INTO work_events (id, org_id, work_item_id, event_type, actor_type, actor_id, payload, occurred_at)
				VALUES ('event_new', 'org_carry', 'work_carry', 'work.commented', 'user', 'person', '{}', '2026-12-02T00:00:00.000Z')`;
			expect(
				await sql`SELECT id, jsonb_typeof(payload) AS payload FROM work_events
					WHERE id LIKE 'event_%' ORDER BY sequence`,
			).toEqual([
				{ id: "event_carry", payload: "object" },
				{ id: "event_new", payload: "object" },
			]);
			const allowDeferred = deferredIn(CORE_COPY_MIGRATIONS);
			expect((await applySchema(query, { allowDeferred })).applied).toEqual([]);
		});

		d1.exec(
			"CREATE TABLE left_behind (id text PRIMARY KEY); INSERT INTO left_behind VALUES ('row');",
		);
		d1.close();
		await withDatabase((_sql, _query, url) =>
			expect(carryLocalD1Forward(file, url)).rejects.toThrow(
				"Postgres has no place for left_behind",
			),
		);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}, 180_000);
