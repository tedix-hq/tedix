import { expect, it, onTestFinished, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../test/core-postgres";
import { ensureActiveKernelHarnessVersion } from "./harness-persistence";
import { gradeRecentKernelRoutes } from "./kernel-route-eval";

it("skips every replayed run without writing a summary when the harness has over 210 results", async () => {
	const { db, engine } = await migratedCoreFixture();
	vi.useFakeTimers({ toFake: ["Date"] });
	onTestFinished(() => vi.useRealTimers());
	const now = "2026-12-01T12:00:00.000Z";
	vi.setSystemTime(new Date(now));

	const orgId = "org-1";
	await seedCoreOrganizations(db, orgId);
	const { version } = await ensureActiveKernelHarnessVersion(db, {
		orgId,
		components: {},
	});
	await engine.query(
		`
		INSERT INTO harness_subject_eval_results
			(id, subject_kind, subject_id, org_id, harness_version_id, score, created_at)
		SELECT 'kser:' || $3 || ':historical-' || i, 'kernel', $1, $2, $3, 1, '2026-12-01T00:00:00.000Z'
		FROM generate_series(0, 210) AS i
	`,
		[version.subjectId, orgId, version.id],
	);

	const runCount = 120;
	await engine.query(
		`
		INSERT INTO kernel_runtime_runs
			(id, organization_id, conversation_id, status, metadata, created_at, updated_at)
		SELECT 'current-' || i, $1, 'home', 'completed', '{}', $2, $2
		FROM generate_series(0, $3::int - 1) AS i
	`,
		[orgId, now, runCount],
	);

	expect(await gradeRecentKernelRoutes(db, { orgId })).toMatchObject({
		runsGraded: runCount,
		runsSkipped: 0,
		harnessVersionId: version.id,
	});
	const summaryCount = async () =>
		(
			await engine.query(
				"SELECT COUNT(*)::int AS count FROM harness_subject_eval_runs",
			)
		).rows[0];
	expect(await summaryCount()).toEqual({ count: 1 });

	vi.setSystemTime(new Date("2026-12-01T12:00:01.000Z"));
	const replay = await gradeRecentKernelRoutes(db, { orgId });
	expect(await summaryCount()).toEqual({ count: 1 });
	expect(replay).toEqual({
		runsGraded: 0,
		runsPassed: 0,
		runsFailed: 0,
		runsSkipped: runCount,
		meanScore: 0,
		harnessVersionId: version.id,
	});
});
