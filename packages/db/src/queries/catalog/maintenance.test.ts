import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { createMigratedPostgres } from "../../test/test-postgres";
import {
	deleteOldCatalogChanges,
	deleteOldCronExecutions,
	deleteOldRuntimeSubmissions,
} from "./maintenance";

async function realDb() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES ('org', 'Org', 'org');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES ('tedi', 'org', 'Tedi', 'tedi');
		INSERT INTO catalog.app_catalog (id, name, connector_type, last_synced_at)
		VALUES ('app1', 'App', 'MCP', '2026-01-01');
	`);
	const ids = async (table: string) =>
		(
			await engine.query<{ id: string }>(`SELECT id FROM ${table} ORDER BY id`)
		).rows.map((row) => row.id);
	return { db, engine, ids };
}

const NEW = new Date().toISOString(); // within the 90d window

it("keeps unfinished and recently finished submissions with their attempts", async () => {
	const { db, engine, ids } = await realDb();
	const insert = (id: string, status: string, updatedAt: string) =>
		engine.query(
			`INSERT INTO runtime_submissions
			(phase, id, organization_id, subject_kind, subject_id, source_kind, status, created_at, updated_at)
			VALUES ('admitted', $1, 'org', 'tedi', 'tedi', 'test', $2, '2020-01-01 00:00:00', $3)`,
			[id, status, updatedAt],
		);
	for (const status of [
		"admitted",
		"running",
		"reserved",
		"settled",
		"failed",
		"canceled",
	]) {
		await insert(status, status, "2020-01-01 00:00:00");
	}
	await insert(
		"recently-finished",
		"settled",
		NEW.replace("T", " ").slice(0, 19),
	);
	await engine.exec(`
		INSERT INTO runtime_submission_attempts (id, submission_id, organization_id, attempt_no)
		SELECT id, id, organization_id, 1 FROM runtime_submissions;
	`);

	expect(await deleteOldRuntimeSubmissions(db, 90)).toBe(3);
	const expected = ["admitted", "recently-finished", "reserved", "running"];
	for (const table of ["runtime_submissions", "runtime_submission_attempts"]) {
		expect(await ids(table)).toEqual(expected);
	}
});

describe("deleteOldCronExecutions (space-format datetime cutoff)", () => {
	// tedi_cron_executions.created_at is left on the CURRENT_TIMESTAMP default
	// (space-format "YYYY-MM-DD HH:MM:SS"), so the retention fn uses a
	// space-format SQL cutoff — NOT an ISO string. This proves that path
	// deletes the space-format rows correctly (an ISO cutoff would mis-sort).
	it("deletes only space-format rows older than the datetime() cutoff", async () => {
		const { db, engine, ids } = await realDb();
		const insert = (id: string, createdAt?: string) =>
			engine.query(
				`INSERT INTO tedi_cron_executions
				(id, tedi_id, org_id, cron_name, fire_key, started_at, created_at)
				VALUES ($1, 'tedi', 'org', 'nightly', $1, '2020-01-01T00:00:00Z',
					coalesce($2, to_char(CURRENT_TIMESTAMP AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS')))`,
				[id, createdAt ?? null],
			);
		// Old: fixed far-past space-format timestamps.
		await insert("old-1", "2020-01-01 00:00:00");
		await insert("old-2", "2021-06-15 12:30:00");
		// New: current space-format timestamp (matches the CURRENT_TIMESTAMP default).
		await insert("new-1");

		const deleted = await deleteOldCronExecutions(db, 90);
		expect(deleted).toBe(2);

		expect(await ids("tedi_cron_executions")).toEqual(["new-1"]);
	});
});

it("drains catalog changes across batches and retains rows at and after the ISO cutoff", async () => {
	const { db, engine, ids } = await realDb();
	const cutoff = Date.parse("2026-05-06T12:00:00.000Z");
	const clock = vi.spyOn(Date, "now").mockReturnValue(cutoff + 90 * 86_400_000);
	try {
		// A space-format cutoff cannot split ISO timestamps on the same day.
		for (const offset of [-5, -4, -3, -2, -1, 0, 1]) {
			await engine.query(
				"INSERT INTO catalog.app_catalog_changes (id, catalog_app_id, change_type, detected_at) VALUES ($1, 'app1', 'updated', $2)",
				[String(offset), new Date(cutoff + offset).toISOString()],
			);
		}

		expect(await deleteOldCatalogChanges(db, 90, 2, 40)).toBe(5);
		expect(await ids("catalog.app_catalog_changes")).toEqual(["0", "1"]);
	} finally {
		clock.mockRestore();
	}
});
