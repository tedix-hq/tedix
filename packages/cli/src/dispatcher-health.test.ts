import { afterEach, describe, expect, test } from "bun:test";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReportDispatcherHealthInputSchema } from "@tedix/api-contract/schemas/dispatcher-health";
import { recordDutyStatus } from "./supervise-duty-status";
import { collectDispatcherHealth } from "./dispatcher-health";
import { logHealth } from "./dispatcher-health-receipts";
import {
	recordDispatcherAdmission,
	recordDispatcherRoutingRevision,
	recordDispatcherSkips,
} from "./dispatcher-health-record";
import {
	dispatcherRestartSignal,
	observeDispatcherSkip,
	updateSource,
	writeDispatcherHealthSource,
} from "./dispatcher-health-source";
import { RunnerLog } from "./runner-log";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

function lane() {
	const root = mkdtempSync(join(tmpdir(), "tedix-dispatcher-health-"));
	roots.push(root);
	const directory = join(root, "dispatchers", "lane-key");
	mkdirSync(directory, { recursive: true });
	return { root, directory };
}

describe("local dispatcher health", () => {
	test("recovers legacy admissions and keeps only the newest admission, clearing routing on restart", () => {
		const { root, directory } = lane();
		const options = {
			scope: ["--workspace", "fixture", "--organization", "org_fixture"],
			executor: "t3",
		};
		const old = {
			attemptId: "11111111-1111-4111-8111-111111111111",
			workItemId: "22222222-2222-4222-8222-222222222222",
		};
		const latest = {
			attemptId: "33333333-3333-4333-8333-333333333333",
			workItemId: "44444444-4444-4444-8444-444444444444",
		};
		const oldAt = "2026-12-17T12:00:00.000Z";
		const latestAt = "2026-12-17T12:01:00.000Z";
		const report = () =>
			ReportDispatcherHealthInputSchema.parse(
				collectDispatcherHealth({ TEDIX_CONFIG_DIR: root })[0],
			);
		writeDispatcherHealthSource(directory, options);
		recordDispatcherRoutingRevision(directory, 0);
		expect(report().duty?.appliedRoutingRevision).toBe(0);
		writeFileSync(
			join(directory, "dispatcher.log"),
			JSON.stringify({
				at: oldAt,
				organization: "org_fixture",
				event: "admitted",
				itemId: old.workItemId,
				reason: `Attempt ${old.attemptId}, t3:private-session, rules`,
			}),
		);
		recordDispatcherRoutingRevision(directory, 2);
		expect(report().duty).toMatchObject({
			latestAdmission: old,
			appliedRoutingRevision: 2,
		});

		recordDispatcherAdmission(directory, latestAt, latest);
		recordDispatcherAdmission(directory, oldAt, old);
		writeDispatcherHealthSource(directory, options);
		const restarted = report();
		expect(restarted).toMatchObject({
			lastAdmissionAt: latestAt,
			duty: { latestAdmission: latest },
		});
		expect(restarted.duty?.appliedRoutingRevision).toBeUndefined();
	});

	test("a restart lets active runs finish when supervisor and runner versions differ", () => {
		const { directory } = lane();
		const path = join(directory, "health-source.json");
		const pid = 4321;
		// What supervisors before 0.45.956 read. They keep running while the
		// runners they start already use the updated CLI.
		const olderSupervisorSignal = () => {
			const row = JSON.parse(readFileSync(path, "utf8"));
			return row.pid === pid && row.restartSignal === "SIGUSR2"
				? "SIGUSR2"
				: "SIGTERM";
		};
		writeDispatcherHealthSource(
			directory,
			{
				scope: ["--workspace", "fixture", "--organization", "org_fixture"],
				executor: "t3",
			},
			pid,
		);
		updateSource(directory, { nextCheckAt: "2026-12-28T09:00:00.000Z" }, pid);
		expect(olderSupervisorSignal()).toBe("SIGUSR2");

		// Runners from 0.45.956 handle the signal but did not save the field.
		const { restartSignal: _, ...unmarked } = JSON.parse(
			readFileSync(path, "utf8"),
		);
		writeFileSync(path, JSON.stringify(unmarked));
		expect(dispatcherRestartSignal(directory, pid)).toBe("SIGUSR2");
		expect(dispatcherRestartSignal(directory, pid + 1)).toBe("SIGTERM");
	});

	test.each(["dispatcher.log", "dispatcher.log.1"])(
		"preserves a timestamp-only admission found beyond the health tail in %s",
		(file) => {
			const { root, directory } = lane();
			const organization = "org_fixture";
			const scope = ["--workspace", "fixture", "--organization", organization];
			const lastAdmissionAt = "2026-12-17T12:00:00.000Z";
			const workItemId = "22222222-2222-4222-8222-222222222222";
			const attemptId = "11111111-1111-4111-8111-111111111111";
			const admission = {
				organization,
				at: lastAdmissionAt,
				event: "admitted",
				itemId: workItemId,
				reason: `Attempt ${attemptId}, session`,
			};
			const entries = [
				admission,
				{
					...admission,
					organization: "org_other",
					reason: `Attempt ${workItemId}, session`,
				},
				{ reason: " ".repeat(300 * 1024) },
			];
			writeDispatcherHealthSource(directory, { scope, executor: "t3" });
			updateSource(directory, { lastAdmissionAt }, process.pid);
			const path = join(directory, file);
			writeFileSync(
				path,
				entries.map((entry) => JSON.stringify(entry)).join("\n"),
			);

			writeDispatcherHealthSource(directory, { scope, executor: "t3" });
			new RunnerLog(directory, scope);
			unlinkSync(path);

			expect(
				collectDispatcherHealth({ TEDIX_CONFIG_DIR: root })[0],
			).toMatchObject({
				lastAdmissionAt,
				duty: { latestAdmission: { workItemId, attemptId } },
			});
		},
	);

	test("recovers the logged admission and repeated failure reason when the saved admission is invalid", () => {
		const { directory } = lane();
		const lastAdmissionAt = "2026-12-17T12:00:00.000Z";
		const reason = "Waiting for disk space";
		const entries = [
			{ at: lastAdmissionAt, event: "admitted" },
			{ at: "2026-12-17T12:01:00.000Z", event: "failed", reason },
			{ at: "2026-12-17T12:02:00.000Z", event: "failed", reason },
		];
		writeFileSync(
			join(directory, "dispatcher.log"),
			entries.map((entry) => JSON.stringify(entry)).join("\n"),
		);

		const now = Date.parse("2026-12-17T12:03:00.000Z");
		expect(logHealth(directory, now, "garbage")).toEqual({
			lastAdmissionAt,
			topReason: { reason, count: 2 },
		});
	});

	test("publishes up to twenty bounded, redacted skips in supervisor health", () => {
		const { root, directory } = lane();
		const env = { TEDIX_CONFIG_DIR: root };
		const now = Date.now();
		const since = new Date(now - 30_000).toISOString();
		const observedAt = new Date(now).toISOString();
		const identity = {
			id: "lane-key",
			kind: "service" as const,
			workspace: "fixture",
			organization: "org_fixture",
			executor: "codex",
		};
		writeDispatcherHealthSource(directory, {
			scope: [
				"--workspace",
				identity.workspace,
				"--organization",
				identity.organization,
			],
			executor: identity.executor,
		});
		recordDutyStatus(env, identity, { state: "running" }, now);
		const reason = `Paused /home/fixture/repo codex:private-session ${"x".repeat(510)}`;
		const observations = Array.from({ length: 21 }, (_, i) => {
			const item = {
				id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, "0")}`,
				version: 1,
			};
			return observeDispatcherSkip(
				item,
				reason,
				observedAt,
				observeDispatcherSkip(item, reason, since),
			);
		});
		recordDispatcherSkips(directory, observedAt, observations);
		const skips = collectDispatcherHealth(env, now)[0]?.duty?.skips;
		expect(skips?.entries).toHaveLength(20);
		expect(skips?.total).toBe(21);
		const first = skips?.entries[0];
		expect(first).toMatchObject({
			workItemId: observations[0]!.workItemId,
			since,
		});
		expect(first!.reason).toContain("Paused");
		expect(first!.reason).not.toMatch(/fixture|private-session/);
		expect(first!.reason.length).toBeLessThanOrEqual(500);
	});
});
