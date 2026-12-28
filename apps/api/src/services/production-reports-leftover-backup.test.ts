import { sha256Hex } from "@tedix/worker-kit/crypto";
import { expect, it } from "vite-plus/test";
import { migratedCoreFixture, seedUnchecked } from "../../test/core-postgres";
import type { BaseContext } from "../rpc/context";
import { backUpLeftoverTables } from "./production-reports-leftover-backup";

const APPROVAL = "00000000-0000-4000-8000-000000000004";

const rows = (count: number, values: (i: number) => string) =>
	Array.from({ length: count }, (_, i) => `(${values(i)})`).join(", ");

async function installation(create = true) {
	const { engine, db } = await migratedCoreFixture();
	if (create)
		await seedUnchecked(
			engine,
			`CREATE TABLE items (id text, body text);
			CREATE TABLE jobs (id text);
			CREATE TABLE app_templates (id text, body text);
			CREATE TABLE memory_fact_citation_backfills (organization_id text, done boolean);
			INSERT INTO items VALUES ${rows(5, (i) => `'i${i}', 'private ${i}'`)};
			INSERT INTO app_templates VALUES ${rows(2, (i) => `'t${i}', 'x'`)};
			INSERT INTO memory_fact_citation_backfills VALUES ${rows(50, (i) => `'o${i}', true`)}`,
		);
	const saved = new Map<string, string>();
	const faults = { loseBackup: false };
	const context = {
		db,
		env: {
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
				backup_leftover_tables: {
					approvalRequestId: APPROVAL,
					executorId: "runner",
				},
			}),
		},
	} as unknown as BaseContext;
	const run = async () =>
		(
			await backUpLeftoverTables({
				context,
				organizationId: "org",
				deadline: Date.now() + 30_000,
				now: new Date(),
			})
		).rows[0]!;
	return { run, saved, faults, engine };
}

it("saves the approved rows, then compares them with the live rows and keeps the tables", async () => {
	const { run, saved, engine } = await installation();
	const first = await run();
	const [[key, text]] = [...saved] as [[string, string]];
	expect(key).toBe(`private/leftover-table-backups/v1/${APPROVAL}.json`);
	expect(first).toEqual({
		step: "backup",
		backup: await sha256Hex(text),
		backupTakenAt: expect.any(String),
		items: 5,
		jobs: 0,
		appTemplates: 2,
		citationMarkers: 50,
		widgetEvents: 0,
		widgetEventsWithItemId: 0,
	});
	expect(JSON.parse(text).tables.items).toContainEqual({
		id: "i3",
		body: "private 3",
	});
	expect(await run()).toMatchObject({ step: "verify", backup: first.backup });

	await seedUnchecked(
		engine,
		"UPDATE items SET body = 'changed' WHERE id = 'i1'",
	);
	await expect(run()).rejects.toThrow("differ from the saved backup");
	expect(
		(await engine.query(`SELECT count(*)::int AS n FROM items`)).rows,
	).toEqual([{ n: 5 }]);
});

it("saves nothing when a count differs or the backup cannot be read back", async () => {
	const { run, saved, faults, engine } = await installation();
	await seedUnchecked(engine, "DELETE FROM app_templates WHERE id = 't1'");
	await expect(run()).rejects.toThrow("not the approved");
	await seedUnchecked(engine, "INSERT INTO app_templates VALUES ('t1', 'x')");
	faults.loseBackup = true;
	await expect(run()).rejects.toThrow("could not be read back");
	expect(saved.size).toBe(0);
});

it("reports the tables absent after the drop without saving", async () => {
	const { run, saved } = await installation(false);
	expect(await run()).toEqual({ step: "absent" });
	expect(saved.size).toBe(0);
});
