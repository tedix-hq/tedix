import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ReportDispatcherHealthInputSchema } from "@tedix/api-contract/schemas/dispatcher-health";
import { recordDutyStatus } from "./supervise-duty-status";
import { collectDispatcherHealth } from "./dispatcher-health";
import { logHealth } from "./dispatcher-health-receipts";
import {
	recordDispatcherRoutingRevision,
	recordDispatcherSkips,
} from "./dispatcher-health-record";
import {
	observeDispatcherSkip,
	writeDispatcherHealthSource,
} from "./dispatcher-health-source";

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

	test("reports applied revisions, including the default, without carrying them across a restart", () => {
		const { root, directory } = lane();
		const options = {
			scope: ["--workspace", "fixture", "--organization", "org_fixture"],
			executor: "codex",
		};
		const report = () =>
			ReportDispatcherHealthInputSchema.parse(
				collectDispatcherHealth({ TEDIX_CONFIG_DIR: root })[0],
			);
		writeDispatcherHealthSource(directory, options);
		recordDispatcherRoutingRevision(directory, 0);
		expect(report().duty?.appliedRoutingRevision).toBe(0);
		recordDispatcherRoutingRevision(directory, 2);
		expect(report().duty?.appliedRoutingRevision).toBe(2);
		writeDispatcherHealthSource(directory, options);
		expect(report().duty?.appliedRoutingRevision).toBeUndefined();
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
		expect(skips?.entries[0]).toEqual({
			workItemId: observations[0]!.workItemId,
			reason: `Paused <path> <session> ${"x".repeat(500)}`.slice(0, 500),
			since,
		});
	});
});
