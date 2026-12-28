import { DatabaseSync } from "node:sqlite";
import { eq } from "drizzle-orm";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createDbClient } from "../client";
import { skillUsageEvents as skillUsageEventsTable } from "../schema-pg/tables/skills";
import { tediCronExecutions as tediCronExecutionsTable } from "../schema-pg/tables/tedis";
import { skillUsageEvents } from "../schema/cognitive";
import { tediCronExecutions } from "../schema/cron-executions";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedPostgres } from "../test/test-postgres";
import { tableDdl } from "../test/schema-ddl";
import { eventLedgerCutoffProblem } from "./event-ledger-archive/policy";
import {
	copyEventLedgerPage,
	EventLedgerArchiveError,
	type EventLedgerScope,
	readEventLedgerParity,
	restoreEventLedgerPage,
} from "./event-ledger-archive/staging";

async function coreStore() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES ('org_a','A','a'), ('org_b','B','b');
		INSERT INTO tedis(id,organization_id,name,slug,status) VALUES
			('tedi_1','org_a','T','t','active'), ('tedi_2','org_b','U','u','active');
		INSERT INTO skill_entries(id,organization_id,title,content) VALUES
			('skill_1','org_a','One','one'), ('skill_2','org_b','Two','two');
	`);
	return db;
}

function logStore() {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	sqlite.exec(
		[skillUsageEvents, tediCronExecutions]
			.flatMap((t) => tableDdl(t, { foreignKeys: false }))
			.join("\n"),
	);
	return createDbClient(createD1Facade(sqlite));
}

const usage = (id: string, createdAt: string, extra = {}) => ({
	id,
	organizationId: "org_a",
	tediId: "tedi_1",
	skillId: "skill_1",
	runId: `run_${id}`,
	source: "workflow_run" as const,
	outcome: "success" as const,
	createdAt,
	...extra,
});

const scope: EventLedgerScope = {
	table: "skill_usage_events",
	organizationId: "org_a",
	before: "2026-03-01",
};

async function parity(
	core: Awaited<ReturnType<typeof coreStore>>,
	logs: ReturnType<typeof logStore>,
) {
	let carry;
	let after: { at: string; id: string } | undefined;
	do {
		const page = await readEventLedgerParity(
			core,
			[logs],
			{ ...scope, after },
			carry,
		);
		carry = page.totals;
		after = page.next ?? undefined;
	} while (after);
	return carry!;
}

const cronScope = { ...scope, table: "tedi_cron_executions" as const };
const cronRun = (id: string, status: "running" | "success" | "failure") => ({
	id,
	tediId: "tedi_1",
	orgId: "org_a",
	cronName: "brain-reflection",
	fireKey: `cron:s:${id}`,
	status,
	startedAt: "2026-01-01T00:00:00.000Z",
});

describe("event ledger staging", () => {
	it("copies one organization's rows before the cutoff, across pages, and keeps core", async () => {
		const core = await coreStore();
		const events = skillUsageEventsTable;
		const logs = logStore();
		const rows = Array.from({ length: 130 }, (_, i) =>
			usage(`u${String(i).padStart(3, "0")}`, "2026-01-15 10:00:00"),
		);
		const all = [
			...rows,
			usage("other_org", "2026-01-15 10:00:00", {
				organizationId: "org_b",
				tediId: "tedi_2",
				skillId: "skill_2",
			}),
			// Same day as the cutoff in SQL timestamp form stays in core.
			usage("cutoff_day", "2026-03-01 00:00:01"),
		];
		await core.insert(events).values(all);
		const before = await parity(core, logs);
		expect(before.missingInLogs).toBe(rows.length);

		const first = await copyEventLedgerPage(core, logs, [], scope);
		await copyEventLedgerPage(core, logs, [], {
			...scope,
			after: first.next ?? undefined,
		});
		// The first page can be retried after both pages have been copied.
		expect(await copyEventLedgerPage(core, logs, [], scope)).toEqual(first);
		const archived = await logs
			.select({ id: skillUsageEvents.id })
			.from(skillUsageEvents);
		expect(archived.map(({ id }) => id).sort()).toEqual(
			rows.map(({ id }) => id),
		);
		expect(await core.select().from(events)).toHaveLength(all.length);
		expect(await parity(core, logs)).toMatchObject({
			coreRows: rows.length,
			logsRows: rows.length,
			missingInLogs: 0,
			missingInCore: 0,
			divergentRows: 0,
			coreDigest: before.coreDigest,
			logsDigest: before.coreDigest,
		});
	});

	it.each(["writer", "sealed"])(
		"skips archived ids and refuses a divergent %s copy",
		async (partition) => {
			const core = await coreStore();
			const writer = logStore();
			const old = logStore();
			const archived = usage("a", "2026-01-01T00:00:00.000Z");
			await core
				.insert(skillUsageEventsTable)
				.values([archived, usage("b", "2026-01-02T00:00:00.000Z")]);
			await old.insert(skillUsageEvents).values(archived);
			await copyEventLedgerPage(core, writer, [old], scope);
			expect(
				await writer.select({ id: skillUsageEvents.id }).from(skillUsageEvents),
			).toEqual([{ id: "b" }]);

			await (partition === "sealed" ? old : writer)
				.update(skillUsageEvents)
				.set({ outcome: "failure" })
				.where(eq(skillUsageEvents.id, partition === "sealed" ? "a" : "b"));
			await expect(
				copyEventLedgerPage(core, writer, [old], scope),
			).rejects.toThrow(EventLedgerArchiveError);
			const { totals } = await readEventLedgerParity(
				core,
				[writer, old],
				scope,
			);
			expect(totals).toMatchObject({ logsRows: 2, divergentRows: 1 });
		},
	);

	it("copies only finished cron runs keyed by org_id", async () => {
		const core = await coreStore();
		const logs = logStore();
		await core
			.insert(tediCronExecutionsTable)
			.values([
				cronRun("done", "success"),
				cronRun("failed", "failure"),
				cronRun("open", "running"),
				{ ...cronRun("foreign", "success"), orgId: "org_b", tediId: "tedi_2" },
			]);
		await copyEventLedgerPage(core, logs, [], cronScope);
		const archived = await logs
			.select({ id: tediCronExecutions.id })
			.from(tediCronExecutions);
		expect(archived.map(({ id }) => id).sort()).toEqual(["done", "failed"]);
	});

	it("restores missing rows into core without overwriting or bypassing replay guards", async () => {
		const core = await coreStore();
		const events = skillUsageEventsTable;
		const logs = logStore();
		const kept = usage("kept", "2026-01-01T00:00:00.000Z");
		const lost = usage("lost", "2026-01-02T00:00:00.000Z");
		await logs
			.insert(skillUsageEvents)
			.values([
				{ ...kept, outcome: "failure" },
				lost,
				usage("guarded", "2026-01-03T00:00:00.000Z"),
			]);
		// A later row holds the guarded row's replay key (run, epoch).
		const replay = usage("replay", "2026-04-01T00:00:00.000Z", {
			runId: "run_guarded",
		});
		await core.insert(events).values([kept, replay]);
		const readCore = () => core.select().from(events).orderBy(events.id);
		const before = await readCore();
		const [keptInCore, replayInCore] = before;

		const dry = await restoreEventLedgerPage(core, [logs], scope, true);
		expect(dry.restoredRows).toBe(2);
		expect(await readCore()).toEqual(before);

		expect(
			await restoreEventLedgerPage(core, [logs], scope, false),
		).toMatchObject({
			restoredRows: 1,
			conflictedRows: 1,
			divergentRows: 1,
		});
		expect(await readCore()).toEqual([
			keptInCore,
			expect.objectContaining(lost),
			replayInCore,
		]);
		const { totals } = await readEventLedgerParity(core, [logs], scope);
		expect(totals.missingInCore).toBe(1);
	});

	it("refuses a cutoff inside the table's keep floor", () => {
		const now = new Date("2026-06-01T12:00:00.000Z");
		expect(
			eventLedgerCutoffProblem("skill_usage_events", "2026-03-03", now),
		).toBe(null);
		expect(
			eventLedgerCutoffProblem("skill_usage_events", "2026-03-04", now),
		).toMatch(/2026-03-03/);
	});

	it("copies from core Postgres to LOGS_DB with equal digests and restores with core foreign keys", async () => {
		const core = await coreStore();
		const crons = tediCronExecutionsTable;
		await core.insert(crons).values({
			...cronRun("finished", "success"),
			finishedAt: "2026-01-01T00:01:00.000Z",
			transitions: { z: 1, a: [2, { y: null, b: "x" }] },
		});
		const original = await core.select().from(crons);
		const logs = logStore();
		await copyEventLedgerPage(core, logs, [], cronScope);
		const { totals } = await readEventLedgerParity(core, [logs], cronScope);
		expect(totals.logsDigest).toBe(totals.coreDigest);

		await core.delete(crons).where(eq(crons.id, "finished"));
		expect(
			await restoreEventLedgerPage(core, [logs], cronScope, false),
		).toMatchObject({
			restoredRows: 1,
		});
		expect(await core.select().from(crons)).toEqual(original);
		expect(
			await restoreEventLedgerPage(core, [logs], cronScope, false),
		).toMatchObject({
			alreadyInCore: 1,
			restoredRows: 0,
		});
		await logs.insert(tediCronExecutions).values({
			...cronRun("orphan", "success"),
			tediId: "missing",
		});
		await expect(
			restoreEventLedgerPage(core, [logs], cronScope, false),
		).rejects.toMatchObject({
			cause: {
				code: "23503",
				constraint: "tedi_cron_executions_tedi_id_tedis_id_fk",
			},
		});
		expect(await core.select().from(crons)).toEqual(original);
	});
});
