import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { eq, sql } from "drizzle-orm";
import { readMigrationFiles } from "drizzle-orm/migrator";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { coreTable } from "../core-store/client";
import { skillUsageEvents } from "../schema/cognitive";
import { tediCronExecutions } from "../schema/cron-executions";
import { createD1Facade } from "../test/d1-facade";
import { createPGliteFacade } from "../test/pglite-facade";
import { tableDdl } from "../test/schema-ddl";
import { eventLedgerCutoffProblem } from "./event-ledger-archive/policy";
import {
	copyEventLedgerPage,
	EventLedgerArchiveError,
	type EventLedgerScope,
	readEventLedgerParity,
	restoreEventLedgerPage,
} from "./event-ledger-archive/staging";

function store() {
	const sqlite = new DatabaseSync(":memory:");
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

async function copyAll(
	core: ReturnType<typeof store>,
	logs: ReturnType<typeof store>,
	historical: ReturnType<typeof store>[] = [],
	input: Parameters<typeof copyEventLedgerPage>[3] = scope,
) {
	let after: { at: string; id: string } | undefined;
	let rows = 0;
	do {
		const page = await copyEventLedgerPage(core, logs, historical, {
			...input,
			after,
		});
		rows += page.verifiedRows;
		after = page.next ?? undefined;
	} while (after);
	return rows;
}

async function parity(
	core: ReturnType<typeof store>,
	partitions: ReturnType<typeof store>[],
	input: EventLedgerScope = scope,
) {
	let carry;
	let after: { at: string; id: string } | undefined;
	do {
		const page = await readEventLedgerParity(
			core,
			partitions,
			{ ...input, after },
			carry,
		);
		carry = page.totals;
		after = page.next ?? undefined;
	} while (after);
	return carry!;
}

describe("event ledger staging", () => {
	it("copies one organization's rows past the cutoff, across pages, and keeps core", async () => {
		const core = store();
		const logs = store();
		const rows = Array.from({ length: 130 }, (_, i) =>
			usage(`u${String(i).padStart(3, "0")}`, "2026-01-15 10:00:00"),
		);
		const all = [
			...rows,
			usage("other_org", "2026-01-15 10:00:00", {
				organizationId: "org_b",
			}),
			// Same day as the cutoff in SQL timestamp form stays in core.
			usage("cutoff_day", "2026-03-01 00:00:01"),
		];
		for (let i = 0; i < all.length; i += 5)
			await core.insert(skillUsageEvents).values(all.slice(i, i + 5));
		const before = await parity(core, [logs]);
		expect(before).toMatchObject({
			coreRows: 130,
			logsRows: 0,
			missingInLogs: 130,
		});

		expect(await copyAll(core, logs)).toBe(130);
		// A replay verifies the same rows and writes nothing new.
		expect(await copyAll(core, logs)).toBe(130);
		expect(await logs.select().from(skillUsageEvents)).toHaveLength(130);
		expect(await core.select().from(skillUsageEvents)).toHaveLength(132);

		const after = await parity(core, [logs]);
		expect(after).toMatchObject({
			coreRows: 130,
			logsRows: 130,
			missingInLogs: 0,
			missingInCore: 0,
			divergentRows: 0,
		});
		expect(after.coreDigest).toBe(after.logsDigest);
		expect(after.coreDigest).toBe(before.coreDigest);
	});

	it("verifies ids held by a historical partition and stops on a divergent copy", async () => {
		const core = store();
		const writer = store();
		const old = store();
		await core
			.insert(skillUsageEvents)
			.values([
				usage("a", "2026-01-01T00:00:00.000Z"),
				usage("b", "2026-01-02T00:00:00.000Z"),
			]);
		await old
			.insert(skillUsageEvents)
			.values(usage("a", "2026-01-01T00:00:00.000Z"));
		expect(await copyAll(core, writer, [old])).toBe(2);
		expect(
			(await writer.select().from(skillUsageEvents)).map((r) => r.id),
		).toEqual(["b"]);
		const both = await parity(core, [writer, old]);
		expect(both).toMatchObject({ logsRows: 2, divergentRows: 0 });

		await writer
			.update(skillUsageEvents)
			.set({ outcome: "failure" })
			.where(eq(skillUsageEvents.id, "b"));
		await expect(copyAll(core, writer, [old])).rejects.toThrow(
			EventLedgerArchiveError,
		);
		expect(await parity(core, [writer, old])).toMatchObject({
			divergentRows: 1,
		});
	});

	it("copies only finished cron runs keyed by org_id", async () => {
		const core = store();
		const logs = store();
		const run = (id: string, status: "running" | "success" | "failure") => ({
			id,
			tediId: "tedi_1",
			orgId: "org_a",
			cronName: "brain-reflection",
			fireKey: `cron:s:${id}`,
			status,
			startedAt: "2026-01-01T00:00:00.000Z",
			transitions: { z: 1, a: [2] },
		});
		await core
			.insert(tediCronExecutions)
			.values([
				run("done", "success"),
				run("failed", "failure"),
				run("open", "running"),
			]);
		const cron = { ...scope, table: "tedi_cron_executions" as const };
		expect(await copyAll(core, logs, [], cron)).toBe(2);
		expect(await parity(core, [logs], cron)).toMatchObject({
			coreRows: 2,
			logsRows: 2,
			divergentRows: 0,
		});
	});

	it("restores missing rows into core without overwriting or bypassing replay guards", async () => {
		const core = store();
		const logs = store();
		await core
			.insert(skillUsageEvents)
			.values([
				usage("kept", "2026-01-01T00:00:00.000Z"),
				usage("lost", "2026-01-02T00:00:00.000Z"),
				usage("guarded", "2026-01-03T00:00:00.000Z"),
			]);
		await copyAll(core, logs);
		const copied = await parity(core, [logs]);
		await core.delete(skillUsageEvents).where(eq(skillUsageEvents.id, "lost"));
		await core
			.delete(skillUsageEvents)
			.where(eq(skillUsageEvents.id, "guarded"));
		// A later row now holds the guarded row's replay key (run, epoch).
		await core.insert(skillUsageEvents).values(
			usage("replay", "2026-04-01T00:00:00.000Z", {
				runId: "run_guarded",
			}),
		);
		expect(await parity(core, [logs])).toMatchObject({ missingInCore: 2 });

		const dry = await restoreEventLedgerPage(core, [logs], scope, true);
		expect(dry).toMatchObject({ restoredRows: 2, alreadyInCore: 1 });
		expect(await core.select().from(skillUsageEvents)).toHaveLength(2);

		const applied = await restoreEventLedgerPage(core, [logs], scope, false);
		expect(applied).toMatchObject({
			dryRun: false,
			restoredRows: 1,
			alreadyInCore: 1,
			conflictedRows: 1,
			divergentRows: 0,
			next: null,
		});
		const restored = await parity(core, [logs]);
		expect(restored).toMatchObject({ missingInCore: 1, missingInLogs: 0 });
		expect(copied.missingInCore).toBe(0);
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
		const fixture = await createPGliteFacade();
		try {
			for (const migration of readMigrationFiles({
				migrationsFolder: fileURLToPath(
					new URL("../../drizzle-pg", import.meta.url),
				),
			}))
				for (const ddl of migration.sql) await fixture.engine.exec(ddl);
			const core = fixture.db;
			await core.run(
				sql`INSERT INTO organizations(id,name,slug) VALUES ('org_a','A','a')`,
			);
			await core.run(
				sql`INSERT INTO tedis(id,organization_id,name,slug,status) VALUES ('tedi_1','org_a','T','t','active')`,
			);
			const crons = coreTable(core, tediCronExecutions);
			await core.insert(crons).values(
				["a", "b"].map((id) => ({
					id,
					tediId: "tedi_1",
					orgId: "org_a",
					cronName: "brain-reflection",
					fireKey: `cron:s:${id}`,
					status: "success" as const,
					startedAt: "2026-01-01T00:00:00.000Z",
					finishedAt: "2026-01-01T00:01:00.000Z",
					transitions: { z: 1, a: [2, { y: null, b: "x" }] },
				})),
			);
			const logs = store();
			const cron = { ...scope, table: "tedi_cron_executions" as const };
			expect(await copyAll(core, logs, [], cron)).toBe(2);
			const copied = await parity(core, [logs], cron);
			expect(copied).toMatchObject({
				coreRows: 2,
				logsRows: 2,
				divergentRows: 0,
			});
			expect(copied.coreDigest).toBe(copied.logsDigest);

			await core.delete(crons).where(eq(crons.id, "b"));
			expect(
				await restoreEventLedgerPage(core, [logs], cron, false),
			).toMatchObject({ restoredRows: 1, alreadyInCore: 1, conflictedRows: 0 });
			const [restored] = await core
				.select()
				.from(crons)
				.where(eq(crons.id, "b"));
			expect(restored?.transitions).toEqual({
				z: 1,
				a: [2, { y: null, b: "x" }],
			});
			expect(await parity(core, [logs], cron)).toEqual(copied);
		} finally {
			await fixture.close();
		}
	}, 60000);
});
