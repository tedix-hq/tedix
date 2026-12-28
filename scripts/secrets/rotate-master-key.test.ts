import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { SQL } from "bun";
import setupTestPostgres from "../../packages/db/src/test/postgres-global-setup";
import { createMigratedPostgres } from "../../packages/db/src/test/test-postgres";
import { generateMasterKey } from "../../packages/db/src/utils/secrets-key-derivation";
import type { CoreQuery } from "../lib/core-postgres";
import { ENCRYPTED_TABLES, parseCli, rotateAll } from "./rotate-master-key";

const newKey = generateMasterKey();
const oldKey = generateMasterKey();
const lostKey = generateMasterKey();
const keys = [newKey, oldKey];

let stopPostgres: (() => Promise<void>) | undefined;
let fixture: Awaited<ReturnType<typeof createMigratedPostgres>>;
let client: SQL;
const query: CoreQuery = async (text, params = []) => [
	...(await client.unsafe(text, [...params])),
];

beforeAll(async () => {
	stopPostgres = await setupTestPostgres();
	fixture = await createMigratedPostgres();
	client = new SQL(fixture.url, { adapter: "postgres", max: 1 });
}, 60_000);
afterAll(async () => {
	await client?.close();
	await fixture?.close();
	await stopPostgres?.();
});

const saltOf = (column: string) =>
	column === "id"
		? "row"
		: column.includes("||")
			? "salt:person:shop.example"
			: "salt";

/** One row per encrypted table, every value under `key`. */
beforeEach(async () => {
	await query("SET session_replication_role = replica");
	for (const { table } of ENCRYPTED_TABLES) await query(`DELETE FROM ${table}`);
	const [org, app, tedi, catalog, channel, signIn] = await Promise.all(
		ENCRYPTED_TABLES.map(({ codec, saltColumn }) =>
			codec.encrypt(oldKey, saltOf(saltColumn), "hunter2"),
		),
	);
	const now = "2026-01-01T00:00:00.000Z";
	for (const [table, column, value] of [
		["organization_secrets", "organization_id", org!],
		["app_secrets", "app_id", app!],
		["tedi_secrets", "tedi_id", tedi!],
	] as const)
		await query(
			`INSERT INTO ${table} (id, ${column}, name, encrypted_value, created_at, updated_at) VALUES ('row', 'salt', 'KEY', $1, $2, $2)`,
			[value, now],
		);
	await query(
		"INSERT INTO catalog.app_catalog (id, name, connector_type, scan_auth_headers, last_synced_at) VALUES ('row', 'App', 'custom', $1, $2)",
		[catalog!, now],
	);
	await query(
		"INSERT INTO provider_event_channels (id, subscription_id, organization_id, token_hash, signing_secret_ciphertext, status, expires_at, created_at) VALUES ('row', 'sub', 'salt', 'hash', $1, 'active', $2, $2)",
		[channel!, now],
	);
	await query(
		"INSERT INTO browser_sign_ins (id, organization_id, user_id, site, encrypted_state, created_at, kept_at, expires_at) VALUES ('row', 'salt', 'person', 'shop.example', $1, $2, $2, $2)",
		[signIn!, now],
	);
});

async function values() {
	return Promise.all(
		ENCRYPTED_TABLES.map(async ({ table, valueColumn }) => {
			const [row] = await query<{ value: string }>(
				`SELECT ${valueColumn} AS value FROM ${table} WHERE id = 'row'`,
			);
			return row!.value;
		}),
	);
}

test("a rotation re-encrypts every table under the new key, and only with --apply", async () => {
	const before = await values();
	const dry = await rotateAll(query, { keys, apply: false, limit: null });
	expect(dry.map(({ staleByKey }) => staleByKey)).toEqual(
		ENCRYPTED_TABLES.map(() => ({ 1: 1 })),
	);
	expect(await values()).toEqual(before);

	const applied = await rotateAll(query, { keys, apply: true, limit: null });
	expect(applied.map(({ rewritten }) => rewritten)).toEqual(
		ENCRYPTED_TABLES.map(() => 1),
	);
	const after = await values();
	for (const [index, { codec, saltColumn }] of ENCRYPTED_TABLES.entries())
		expect(await codec.decrypt(newKey, saltOf(saltColumn), after[index]!)).toBe(
			"hunter2",
		);
});

test("an unreadable row and a row changed meanwhile are left untouched", async () => {
	const { codec, table } = ENCRYPTED_TABLES[0]!;
	const lost = await codec.encrypt(lostKey, "salt", "gone");
	await query(
		`INSERT INTO ${table} (id, organization_id, name, encrypted_value, created_at, updated_at) VALUES ('lost', 'salt', 'LOST', $1, '', '')`,
		[lost],
	);
	const changed = await codec.encrypt(newKey, "salt", "changed");
	const racing: CoreQuery = async (text, params) => {
		if (text.startsWith("UPDATE"))
			await query(`UPDATE ${table} SET encrypted_value = $1 WHERE id = 'row'`, [
				changed,
			]);
		return query(text, params);
	};
	const [report] = await rotateAll(racing, {
		keys,
		apply: true,
		limit: null,
		tables: [ENCRYPTED_TABLES[0]!],
	});
	expect(report).toMatchObject({
		unreadableIds: ["lost"],
		rewritten: 0,
		skipped: 1,
	});
	const rows = await query(`SELECT id, encrypted_value FROM ${table}`);
	expect(rows).toEqual(
		expect.arrayContaining([
			{ id: "lost", encrypted_value: lost },
			{ id: "row", encrypted_value: changed },
		]),
	);
});

test("parseCli makes writes opt-in", () => {
	expect(parseCli(["--limit", "5"])).toEqual({ apply: false, limit: 5 });
	expect(parseCli(["--apply"])).toEqual({ apply: true, limit: null });
	expect(() => parseCli(["--limit", "0"])).toThrow();
	expect(() => parseCli(["--remote"])).toThrow("Unknown argument");
});
