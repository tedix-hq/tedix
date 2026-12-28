import { createCoreStore } from "@tedix/db/core-store/client";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { expect, it, onTestFinished } from "vite-plus/test";
import { migratedCoreFixture, seedUnchecked } from "../../test/core-postgres";
import type { BaseContext } from "../rpc/context";
import {
	repairCatalogLinks,
	runCatalogLinkHealth,
} from "./production-reports-catalog-links";

const ORG = "00000000-0000-4000-8000-000000000001";
const FILE = {
	workspaceId: "00000000-0000-4000-8000-000000000002",
	resourceId: "00000000-0000-4000-8000-000000000003",
};
const APPROVAL = "00000000-0000-4000-8000-000000000004";

const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
const tuples = (rows: string[][]) =>
	rows.map((row) => `(${row.map(quote).join(", ")})`);
const range = (length: number) => Array.from({ length }, (_, i) => i);

/** Made-up apps with the approved counts: 15 good bases with 30 installs, 19 and 67 more. */
function sample() {
	const apps: { id: string; base?: string; link: string }[] = [];
	const plan: string[][] = [];
	const broken = (id: string, to: string, group: string, base?: string) => {
		apps.push({ id, base, link: `gone-${base ?? id}` });
		plan.push([id, `gone-${base ?? id}`, to, group]);
	};
	for (const i of range(18)) apps.push({ id: `good-${i}`, link: `entry-${i}` });
	for (const i of range(30))
		broken(`a-${i}`, `entry-${i % 15}`, "A", `good-${i % 15}`);
	for (const i of range(9)) broken(`b-${i}`, `address-${i}`, "B");
	for (const i of range(10))
		broken(`b-install-${i}`, `address-${i % 9}`, "B", `b-${i % 9}`);
	for (const i of range(28)) broken(`c-${i}`, `new-${i}`, "C");
	for (const i of range(39))
		broken(`c-install-${i}`, `new-${i % 28}`, "C", `c-${i % 28}`);
	return { apps, plan };
}

/** The reviewed file's three lists, each row on its own line with a comment. */
const reviewedFile = (plan: string[][]) =>
	Object.entries({
		plan,
		new_entry: range(28).map((i) => [`new-${i}`, `It's (new), ${i}`, "mcp"]),
		target: range(9).map((i) => [`address-${i}`, `hash-${i}`, "ENABLED"]),
	})
		.map(([table, rows]) => {
			const lines = tuples(rows).map(
				(row, i) => `  ${row}${i < rows.length - 1 ? "," : ""}  -- it's ${i}`,
			);
			return `INSERT INTO ${table} VALUES\n${lines.join("\n")}\n;\n`;
		})
		.join("\n");

async function installation(change?: (plan: string[][]) => void) {
	const { engine, url } = await migratedCoreFixture();
	const { apps, plan } = sample();
	const entries = [
		...range(18).map((i) => [`entry-${i}`, `entry-${i}`, `other-${i}`]),
		...range(9).map((i) => [`address-${i}`, `address-${i}`, `hash-${i}`]),
	];
	await seedUnchecked(
		engine,
		`INSERT INTO catalog.app_catalog (id, name, slug, mcp_endpoint_hash, connector_type, status, last_synced_at)
			SELECT id, id, slug, hash, 'MCP', 'ENABLED', '2026-12-01'
			FROM (VALUES ${tuples(entries).join()}) AS e(id, slug, hash);
		INSERT INTO apps (id, organization_id, name, slug, source_app_id, catalog_app_id, created_at, updated_at)
			SELECT id, '${ORG}', id, id, nullif(base, ''), link, '2026-12-01', '2026-12-01'
			FROM (VALUES ${tuples(apps.map((app) => [app.id, app.base ?? "", app.link])).join()}) AS a(id, base, link)`,
	);
	// The API's own driver, with a login that can change rows but no tables.
	const role = `data_only_${crypto.randomUUID().slice(0, 8)}`;
	await engine.exec(
		`CREATE ROLE ${role} LOGIN IN ROLE pg_read_all_data, pg_write_all_data`,
	);
	const login = new URL(url);
	login.username = role;
	const store = await createCoreStore({ CORE_DATABASE_URL: login.href });
	onTestFinished(async () => {
		await store.close();
		await engine.exec(`DROP ROLE ${role}`);
	});

	change?.(plan);
	const file = reviewedFile(plan);
	const saved = new Map<string, string>();
	const faults = { loseBackup: false };
	const context = {
		db: store.db,
		env: {
			SKILL_ARTIFACTS: {
				get: async (key: string) =>
					key ===
					`workspace-files/${ORG}/${FILE.workspaceId}/${FILE.resourceId}`
						? { text: async () => file }
						: null,
			},
			TEDI_R2_BUCKET: {
				put: async (key: string, text: string) => {
					if (!faults.loseBackup) saved.set(key, text);
				},
				get: async (key: string) => {
					const text = saved.get(key);
					return text === undefined ? null : { text: async () => text };
				},
			},
			PRODUCTION_WRITE_REPORT_GRANTS: JSON.stringify({
				repair_catalog_links: {
					approvalRequestId: APPROVAL,
					executorId: "runner",
					reviewedFile: FILE,
				},
			}),
		},
	} as unknown as BaseContext;
	const digest = await sha256Hex(file);
	const health = async () =>
		(
			await runCatalogLinkHealth({
				context,
				organizationId: ORG,
				deadline: Date.now() + 30_000,
				now: new Date(),
			})
		).rows[0]!;
	const run = async (sha256 = digest) =>
		(
			await repairCatalogLinks(
				{
					context,
					organizationId: ORG,
					deadline: Date.now() + 30_000,
					now: new Date(),
				},
				sha256,
			)
		).rows[0]!;
	/** Every app and catalog entry, so any kept write shows. */
	const stored = async () =>
		(
			await engine.query<{ apps: object[]; entries: object[] }>(
				`SELECT (SELECT json_agg(a ORDER BY id) FROM apps a) AS apps,
					(SELECT json_agg(c ORDER BY id) FROM catalog.app_catalog c) AS entries`,
			)
		).rows[0]!;
	return { run, health, stored, saved, faults, engine };
}

it("saves the links first, commits the approved counts, and refuses a second repair", async () => {
	const { run, health, stored, saved, engine } = await installation();
	const before = await stored();
	expect(await health()).toEqual({
		brokenLinks: 116,
		linkedApps: 134,
		linkedAppsCreatedSince: 0,
		disabledEntriesWithoutSlug: 0,
	});
	expect(await run()).toMatchObject({ step: "backup", backupRows: 116 });
	expect(await stored()).toEqual(before);
	const [[key, text]] = [...saved] as [[string, string]];
	expect(key).toBe(`private/catalog-link-backups/v1/${APPROVAL}.json`);
	expect(JSON.parse(text).links).toContainEqual(
		expect.objectContaining({ appId: "a-16", catalogAppId: "gone-good-1" }),
	);

	expect(await run()).toEqual({
		step: "repair",
		backup: await sha256Hex(text),
		backupTakenAt: expect.any(String),
		backupRows: 116,
		appsFollowingBaseApp: 30,
		appsMovedToSameAddress: 19,
		appsGivenNewEntry: 67,
		entriesAdded: 28,
		brokenLinksBefore: 116,
		brokenLinksAfter: 0,
		linkedApps: 134,
		disabledEntriesWithoutSlug: 28,
	});
	const after = await stored();
	const links = new Map(sample().plan.map(([id, , to]) => [id, to]));
	expect(after.apps).toEqual(
		before.apps.map((app) => {
			const to = links.get((app as { id: string }).id);
			return to ? { ...app, catalog_app_id: to } : app;
		}),
	);
	expect(after.entries).toContainEqual(
		expect.objectContaining({ id: "new-3", name: "It's (new), 3", slug: null }),
	);

	await expect(run()).rejects.toThrow("expected 116 broken links, found 0");
	expect(await stored()).toEqual(after);

	// Stored times come with a space or a T between date and time.
	await seedUnchecked(
		engine,
		`INSERT INTO apps (id, organization_id, name, slug, catalog_app_id, created_at, updated_at) VALUES
			('late-1', '${ORG}', 'late-1', 'late-1', 'entry-1', '2026-12-27 00:00:01', '2026-12-27'),
			('late-2', '${ORG}', 'late-2', 'late-2', NULL, '2026-12-28T01:00:00Z', '2026-12-28')`,
	);
	expect(await health()).toEqual({
		brokenLinks: 0,
		linkedApps: 135,
		linkedAppsCreatedSince: 1,
		disabledEntriesWithoutSlug: 28,
	});
});

it.each([
	[
		"a changed link",
		"UPDATE apps SET catalog_app_id = 'gone-other' WHERE id = 'c-install-5'",
		"expected 116 planned apps unchanged, found 115",
	],
	[
		"another address on an entry",
		"UPDATE catalog.app_catalog SET mcp_endpoint_hash = 'moved' WHERE id = 'address-4'",
		"expected 9 group B entries with the reviewed endpoint and status, found 8",
	],
])("keeps nothing after %s", async (_name, change, message) => {
	const { run, stored, engine } = await installation();
	await run();
	await seedUnchecked(engine, change);
	const before = await stored();
	await expect(run()).rejects.toThrow(message);
	expect(await stored()).toEqual(before);
});

it("undoes both writes when the result is wrong", async () => {
	const { run, stored } = await installation((plan) => {
		plan.find(([id]) => id === "c-install-5")![2] = "new-6";
	});
	await run();
	const before = await stored();
	await expect(run()).rejects.toThrow("installs that differ from their base");
	expect(await stored()).toEqual(before);
});

it("changes nothing without the reviewed file or a readable backup", async () => {
	const { run, stored, saved, faults } = await installation();
	const before = await stored();
	await expect(run("another digest")).rejects.toThrow("missing or changed");
	expect(saved.size).toBe(0);
	faults.loseBackup = true;
	await expect(run()).rejects.toThrow("could not be read back");
	expect(await stored()).toEqual(before);
});
