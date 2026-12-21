import { afterAll, expect, test } from "vite-plus/test";
import { commitmentPreflight, digest, migration } from "./commitment-preflight";
import { copyPostgresServer } from "./postgres-fixture";

const server = copyPostgresServer();
afterAll(server.close);

test("bounded wake sample, conflicts, ledger mismatch and independent unknowns", async () => {
	await server.withPg(async (db) => {
		const file = Bun.file(
			new URL(
				`../../../packages/db/drizzle-pg/${migration}/migration.sql`,
				import.meta.url,
			),
		);
		expect(
			new Bun.CryptoHasher("sha256")
				.update(await file.arrayBuffer())
				.digest("hex"),
		).toBe(digest);
		await db.exec(`CREATE TABLE work_items (id text);
			CREATE TABLE commitment_wake_outbox (id text PRIMARY KEY, next_send_at text, due_at text, completed_at text);
			INSERT INTO commitment_wake_outbox SELECT 'private-'||i, now()::text, (now()-interval '1 hour')::text, NULL FROM generate_series(1,300) i;
			CREATE FUNCTION commitment_wake_outbox_work_item_fn() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RETURN NEW; END $$;
			CREATE TRIGGER commitment_wake_outbox_work_item AFTER INSERT ON work_items FOR EACH ROW EXECUTE FUNCTION commitment_wake_outbox_work_item_fn();
			CREATE TABLE core_copy_migrations (name text PRIMARY KEY, sha256 text);
			CREATE TABLE core_copy_migration_steps (name text, step int, applied_at timestamptz, PRIMARY KEY(name,step));
			INSERT INTO core_copy_migrations VALUES ('${migration}','wrong');
			INSERT INTO core_copy_migration_steps VALUES ('${migration}',1,NULL)`);
		const sample = await commitmentPreflight(db.query);
		expect(
			sample.tables?.find((row) => row.name === "work_items")?.trigger_present,
		).toBe(true);
		expect(sample.functions?.filter((row) => row.present)).toHaveLength(1);
		expect(sample.state?.unique_outbox_id).toBe(true);
		expect(sample.ledger).toMatchObject({
			digest_matches: false,
			unfinished_steps: true,
		});
		expect(sample.checkpoint).toBeNull();
		expect(sample.queuePrefix).toMatchObject({
			possibly_truncated: true,
			due_in_sample: "257",
			delayed_in_sample: "257",
		});
		expect(JSON.stringify(sample)).not.toContain("private-");
		await db.exec(`ALTER TABLE commitment_wake_outbox DROP CONSTRAINT commitment_wake_outbox_pkey;
			CREATE TABLE platform_cron_checkpoints(schedule_id text PRIMARY KEY, through text);
			INSERT INTO platform_cron_checkpoints VALUES ('commitment-wakes',now()::text)`);
		const next = await commitmentPreflight(db.query);
		expect(next.queuePrefix).toBeNull();
		expect(next.checkpoint?.through_epoch).toBeTruthy();
		expect(next.state?.unique_outbox_id).toBe(false);
	});
}, 120000);
