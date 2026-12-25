import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbQueryClient } from "../query-client";
import { createMigratedPostgres } from "../test/test-postgres";
import { upsertDispatcherHealthReport } from "./work-items/dispatcher-health-reports";
import { recordMachineToolPoll } from "./machines/polls";
import { isMachineReporter, listMachines } from "./machines/reports";

const T0 = "2026-11-19T10:00:00.000Z";
const after = (seconds: number) =>
	new Date(Date.parse(T0) + seconds * 1_000).toISOString();
async function fixture() {
	const { db, close, engine } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id, name, slug)
		VALUES ('org', 'Example', 'example'), ('other', 'Other', 'other');
	`);
	return db;
}

function report(
	db: DbQueryClient,
	overrides: Partial<Parameters<typeof upsertDispatcherHealthReport>[1]> = {},
) {
	return upsertDispatcherHealthReport(db, {
		orgId: "org",
		reporterId: "reporter-1",
		executor: "codex",
		lane: "codex",
		running: true,
		observedAt: T0,
		reportedAt: T0,
		machineName: "studio",
		machineTools: ["read_file", "read_runner_state", "run_anything"],
		reportedBy: "user:owner",
		...overrides,
	});
}

describe("machines", () => {
	it("groups health reports by machine name within one organization", async () => {
		const db = await fixture();
		await report(db);
		await report(db, { executor: "claude", lane: "claude" });
		await report(db, { executor: "supervisor", lane: "supervisor" });
		await report(db, {
			reporterId: "reporter-2",
			machineName: "laptop",
			machineTools: [],
			reportedAt: after(-600),
		});
		await report(db, { reporterId: "old-cli", machineName: null });
		await report(db, { orgId: "other", machineName: "elsewhere" });

		expect(await listMachines(db, { orgId: "org", at: after(60) })).toEqual([
			{
				machineName: "laptop",
				executors: ["codex"],
				lastSeenAt: after(-600),
				cliVersion: null,
				machineTools: [],
				online: false,
			},
			{
				machineName: "studio",
				executors: ["claude", "codex"],
				lastSeenAt: T0,
				cliVersion: null,
				// A tool name this server does not know is dropped.
				machineTools: ["read_file", "read_runner_state"],
				online: true,
			},
		]);
		expect(
			(await listMachines(db, { orgId: "org", at: after(601) })).map(
				(machine) => machine.online,
			),
		).toEqual([false, false]);
	});

	it("recognises a reporter only by the account that sent its health report", async () => {
		const db = await fixture();
		await report(db);
		const who = {
			orgId: "org",
			reporterId: "reporter-1",
			machineName: "studio",
			reportedBy: "user:owner",
		};
		expect(await isMachineReporter(db, who)).toBe(true);
		expect(
			await isMachineReporter(db, { ...who, reportedBy: "user:other" }),
		).toBe(false);
		expect(await isMachineReporter(db, { ...who, machineName: "laptop" })).toBe(
			false,
		);
		expect(await isMachineReporter(db, { ...who, orgId: "other" })).toBe(false);
	});

	it("keeps a machine online after an empty poll and throttles refreshes across runners", async () => {
		const db = await fixture();
		await report(db);
		await report(db, { reporterId: "reporter-2", machineName: "Studio" });
		const poll = (machineName: string, seconds: number) =>
			recordMachineToolPoll(db, {
				orgId: "org",
				machineName,
				at: after(seconds),
			});

		await poll("studio", 601);
		await poll("Studio", 660);
		expect(
			await listMachines(db, { orgId: "org", at: after(1201) }),
		).toMatchObject([{ lastSeenAt: after(601), online: true }]);
		await poll("studio", 661);
		expect(
			await listMachines(db, { orgId: "org", at: after(1262) }),
		).toMatchObject([{ lastSeenAt: after(661), online: false }]);
	});
});
