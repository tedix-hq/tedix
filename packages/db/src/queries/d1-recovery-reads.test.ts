import { readFileSync } from "node:fs";
import { expect, it } from "vite-plus/test";
import { createMigratedSqlite } from "../test/migrated-sqlite";

const migration = "20261116000545_d1_recovery_read_indexes";
const startedAt = "2026-11-15T23:00:00.000Z";

function insertEvent(sqlite: ReturnType<typeof createMigratedSqlite>) {
	const statement = sqlite.prepare(`INSERT INTO tedi_runtime_events
		(id,organization_id,tedi_id,run_id,kind,runtime_backend,created_at)
		VALUES (?,?,?,?,?,'cloudflare-agents',?)`);
	return (
		id: string,
		run: string | null,
		kind = "run.started",
		org = "org-1",
		tedi = "tedi-1",
	) => statement.run(id, org, tedi, run, kind, startedAt);
}

it("backfills only starts with a terminal receipt for the same tenant, tedi and run", () => {
	const sqlite = createMigratedSqlite({
		foreignKeys: false,
		beforeMigration: migration,
	});
	const event = insertEvent(sqlite);
	event("done-start", "done");
	event("done-end", "done", "run.completed");
	event("open-start", "open");
	event("other-org", "open", "run.failed", "org-2");
	event("other-tedi", "open", "run.canceled", "org-1", "tedi-2");
	event("null-start", null);
	sqlite.exec(
		readFileSync(
			new URL(`../../drizzle/${migration}/migration.sql`, import.meta.url),
			"utf8",
		),
	);
	expect(
		sqlite
			.prepare(
				"SELECT id,terminal_seen FROM tedi_runtime_events WHERE kind='run.started' ORDER BY id",
			)
			.all(),
	).toEqual([
		{ id: "done-start", terminal_seen: 1 },
		{ id: "null-start", terminal_seen: 0 },
		{ id: "open-start", terminal_seen: 0 },
	]);
});

it.each(["run.completed", "run.failed", "run.canceled"])(
	"marks both arrival orders for %s and preserves the marker after log rotation",
	(kind) => {
		const sqlite = createMigratedSqlite({ foreignKeys: false });
		const event = insertEvent(sqlite);
		event("start-first", "first");
		event("end-second", "first", kind);
		event("end-first", "second", kind);
		event("start-second", "second");
		event("duplicate-start", "second");
		event("other-org-start", "first", "run.started", "org-2");
		event("other-tedi-start", "first", "run.started", "org-1", "tedi-2");
		sqlite.exec("DELETE FROM tedi_runtime_events WHERE kind <> 'run.started'");
		expect(
			sqlite
				.prepare("SELECT id,terminal_seen FROM tedi_runtime_events ORDER BY id")
				.all(),
		).toEqual([
			{ id: "duplicate-start", terminal_seen: 1 },
			{ id: "other-org-start", terminal_seen: 0 },
			{ id: "other-tedi-start", terminal_seen: 0 },
			{ id: "start-first", terminal_seen: 1 },
			{ id: "start-second", terminal_seen: 1 },
		]);
	},
);
