import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, test } from "vite-plus/test";
import postgres from "postgres";
import {
	startLocalPostgres,
	type LocalPostgres,
} from "@tedix/db/test/local-postgres";
import { createIsolatedDatabase } from "@tedix/db/test/test-postgres";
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

// No other check runs the installer itself, so its recovery steps could stop
// working while the runner's own resume tests stay green.
test("a killed first install is released and finished with installer commands", async () => {
	const installer = (url: string, ...args: string[]) => {
		const child = spawn(
			"bun",
			["scripts/selfhost/install-schema.ts", ...args, "--database-url", url],
			{ cwd: fileURLToPath(new URL("../../..", import.meta.url)) },
		);
		let output = "";
		child.stdout.on("data", (data) => (output += data));
		child.stderr.on("data", (data) => (output += data));
		const done = once(child, "close").then(([code]) => ({ code, output }));
		return { child, done };
	};
	// The log databases need a generated installation and workerd.
	const postgres = ["install", "--only", "postgres"];
	await withDatabase(async (sql, _query, url) => {
		const ledgerRows = async () => {
			const [{ present }] =
				await sql`SELECT to_regclass('core_copy_migrations') IS NOT NULL AS present`;
			if (!present) return 0;
			const [{ n }] =
				await sql`SELECT count(*)::int AS n FROM core_copy_migrations`;
			return n as number;
		};
		const first = installer(url, ...postgres);
		while ((await ledgerRows()) < 5) {
			if (first.child.exitCode !== null)
				throw new Error((await first.done).output);
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
		first.child.kill("SIGKILL");
		await first.done;
		expect(await ledgerRows()).toBeLessThan(CORE_COPY_MIGRATIONS.length);

		const refused = await installer(url, ...postgres).done;
		expect(refused.code).toBe(1);
		const owner = /release .*--owner (\S+) --verified-quiescent/.exec(
			refused.output,
		)?.[1];
		if (!owner) throw new Error(refused.output);
		await sql`UPDATE core_copy_schema_locks SET expires_at = now() - interval '1 second'`;
		// Another test's index build on the same server also blocks a release.
		// Releases run this suite on Bun 1.4.5, which has no expect.poll.
		const release = () =>
			installer(url, "release", "--owner", owner, "--verified-quiescent").done;
		const deadline = Date.now() + 30_000;
		let released = await release();
		while (
			!released.output.includes('"released":true') &&
			Date.now() < deadline
		) {
			await new Promise((resolve) => setTimeout(resolve, 100));
			released = await release();
		}
		expect(released.output).toContain('"released":true');

		const resumed = await installer(url, ...postgres).done;
		expect(resumed).toMatchObject({ code: 0 });
		expect(await ledgerRows()).toBe(CORE_COPY_MIGRATIONS.length);
		// A leftover marker would let a later upgrade skip naming deferred ones.
		expect(
			await sql`SELECT to_regclass('selfhost_first_install') AS marker`,
		).toEqual([{ marker: null }]);
	});
}, 180_000);
