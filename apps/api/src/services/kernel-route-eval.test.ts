import { DatabaseSync } from "node:sqlite";
import { createDbClient } from "@tedix/db/client";
import { kernelRuntimeEvents } from "@tedix/db/schema/runtime-event-ledgers";
import { kernelRuntimeRuns } from "@tedix/db/schema/kernel-runtime-runs";
import {
	harnessSubjectEvalResults,
	harnessSubjectEvalRuns,
} from "@tedix/db/schema/harness-evaluations";
import { harnessSubjectVersions } from "@tedix/db/schema/harness-versions";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { expect, it, onTestFinished, vi } from "vite-plus/test";
import { ensureActiveKernelHarnessVersion } from "./harness-persistence";
import { gradeRecentKernelRoutes } from "./kernel-route-eval";

it("skips every replayed run without writing a summary when the harness has over 210 results", async () => {
	const sqlite = new DatabaseSync(":memory:");
	onTestFinished(() => sqlite.close());
	vi.useFakeTimers({ toFake: ["Date"] });
	onTestFinished(() => vi.useRealTimers());
	const now = "2026-12-01T12:00:00.000Z";
	vi.setSystemTime(new Date(now));

	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		schemaDdl(
			kernelRuntimeEvents,
			kernelRuntimeRuns,
			harnessSubjectEvalResults,
			harnessSubjectEvalRuns,
			harnessSubjectVersions,
		),
	);
	const db = createDbClient(createD1Facade(sqlite));
	const orgId = "org-1";
	const { version } = await ensureActiveKernelHarnessVersion(db, {
		orgId,
		components: {},
	});
	const insertResult = sqlite.prepare(`
		INSERT INTO harness_subject_eval_results
			(id, subject_kind, subject_id, org_id, harness_version_id, score, created_at)
		VALUES (?, 'kernel', ?, ?, ?, 1, '2026-12-01T00:00:00.000Z')
	`);
	for (let i = 0; i < 211; i++) {
		insertResult.run(
			`kser:${version.id}:historical-${i}`,
			version.subjectId,
			orgId,
			version.id,
		);
	}

	const insertRun = sqlite.prepare(`
		INSERT INTO kernel_runtime_runs
			(id, organization_id, conversation_id, status, metadata, created_at, updated_at)
		VALUES (?, ?, 'home', 'completed', '{}', ?, ?)
	`);
	const runCount = 120;
	for (let i = 0; i < runCount; i++) {
		insertRun.run(`current-${i}`, orgId, now, now);
	}

	expect(await gradeRecentKernelRoutes(db, { orgId })).toMatchObject({
		runsGraded: runCount,
		runsSkipped: 0,
		harnessVersionId: version.id,
	});
	const summaryCount = sqlite.prepare(
		"SELECT COUNT(*) AS count FROM harness_subject_eval_runs",
	);
	expect(summaryCount.get()).toEqual({ count: 1 });

	vi.setSystemTime(new Date("2026-12-01T12:00:01.000Z"));
	const replay = await gradeRecentKernelRoutes(db, { orgId });
	expect(summaryCount.get()).toEqual({ count: 1 });
	expect(replay).toEqual({
		runsGraded: 0,
		runsPassed: 0,
		runsFailed: 0,
		runsSkipped: runCount,
		meanScore: 0,
		harnessVersionId: version.id,
	});
});
