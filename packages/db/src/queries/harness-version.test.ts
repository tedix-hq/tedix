import {
	type HarnessEvalRunReport,
	summarizeHarnessEvalTrials,
} from "@tedix/api-contract/schemas/harness-eval-report";
import {
	DEFAULT_EVAL_LANE,
	type HarnessEvalResult,
	type HarnessEvalRun,
	type HarnessSubjectEvalRun,
} from "@tedix/api-contract/schemas/harness-eval";
import type { TraceBundle } from "@tedix/api-contract/schemas/harness-trace-bundle";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import { getEvalSummaryForVersion } from "./harness-version/eval-readers";
import {
	recordEvalResult,
	recordEvalRun,
	recordSubjectEvalRun,
} from "./harness-version/evaluations";
import { ensureActiveKernelHarnessVersion } from "./harness-version/subjects";
import { mergeTraceBundleMetadata } from "./harness-version/trace-bundle-metadata";
import { recordTraceBundle } from "./harness-version/trace-bundles";
import { nextHarnessVersionString } from "./harness-version/versions";

const owner = { tediId: "tedi-1", orgId: "org-1", harnessVersionId: "hv-1" };
const foreignOwner = {
	tediId: "tedi-2",
	orgId: "org-2",
	harnessVersionId: "hv-2",
};

function evalResult(over: Partial<HarnessEvalResult> = {}): HarnessEvalResult {
	return {
		id: "her_1",
		...owner,
		score: 0.9,
		gates: { task_success: true },
		passed: true,
		lane: "validation",
		taskSetId: "taskset_v1",
		createdAt: "2026-05-31T00:00:00.000Z",
		...over,
	};
}

async function ownershipFixture() {
	const fixture = await createMigratedPostgres();
	onTestFinished(fixture.close);
	await fixture.engine.exec(`
		INSERT INTO organizations (id, name, slug) VALUES
			('org-1', 'One', 'one'), ('org-2', 'Two', 'two');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('tedi-1', 'org-1', 'One', 'one'),
			('tedi-peer', 'org-1', 'Peer', 'peer'),
			('tedi-2', 'org-2', 'Two', 'two');
		INSERT INTO harness_versions (id, tedi_id, org_id, version, created_at) VALUES
			('hv-1', 'tedi-1', 'org-1', '1', '2026-09-22T00:00:00.000Z'),
			('hv-peer', 'tedi-peer', 'org-1', '1', '2026-09-22T00:00:00.000Z'),
			('hv-2', 'tedi-2', 'org-2', '1', '2026-09-22T00:00:00.000Z'),
			('hv-1b', 'tedi-1', 'org-1', '2', '2026-09-23T00:00:00.000Z');
	`);
	return fixture;
}

function evalRun(over: Partial<HarnessEvalRun> = {}): HarnessEvalRun {
	return {
		id: "run-1",
		...owner,
		lane: "validation",
		taskSetId: "tasks-1",
		total: 1,
		passed: 1,
		failed: 0,
		meanScore: 1,
		eligible: true,
		createdAt: "2026-09-22T00:00:00.000Z",
		...over,
	};
}

function evalReport(costUsdMicros = 100): HarnessEvalRunReport {
	const trials = [1, 2].map((ordinal) => ({
		id: `trial-${ordinal}`,
		ordinal,
		seed: `seed-${ordinal}`,
		inputDigest: `sha256:${"a".repeat(64)}`,
		settingsDigest: `sha256:${"b".repeat(64)}`,
		status: "completed" as const,
		score: 1,
		passed: true,
		steps: [
			{
				sequence: 1,
				inputTokens: 50,
				outputTokens: 10,
				costUsdMicros,
				cacheBoundaries: [
					{
						key: "system:v1",
						opportunityTokens: 40,
						cacheReadTokens: 30,
					},
				],
			},
		],
	}));
	return {
		protocolVersion: 1,
		replayGroupKey: "tasks-1:model-1",
		trials,
		summary: summarizeHarnessEvalTrials(trials),
	};
}

function subjectEvalRun(
	over: Partial<HarnessSubjectEvalRun> = {},
): HarnessSubjectEvalRun {
	return {
		id: "subject-run-1",
		subjectKind: "kernel",
		subjectId: "kernel:org-1",
		tediId: null,
		orgId: "org-1",
		harnessVersionId: "subject-hv-1",
		lane: "validation",
		taskSetId: "tasks-1",
		total: 2,
		passed: 2,
		failed: 0,
		meanScore: 1,
		eligible: true,
		report: evalReport(),
		createdAt: "2026-09-22T00:00:00.000Z",
		...over,
	};
}

function traceBundle(over: Partial<TraceBundle> = {}): TraceBundle {
	return {
		id: "bundle-1",
		...owner,
		runId: "run-1",
		createdAt: "2026-09-22T00:00:00.000Z",
		eventIds: [],
		rationaleRecordIds: [],
		artifactIds: [],
		workstation: null,
		...over,
	};
}

describe("harness eval ownership boundary", () => {
	it("rejects a version from another organization and accepts the owned version", async () => {
		const { db } = await ownershipFixture();
		expect(await recordEvalRun(db, evalRun({ harnessVersionId: "hv-2" }))).toBe(
			false,
		);
		expect(
			await recordEvalRun(db, evalRun({ harnessVersionId: "hv-1b" })),
		).toBe(true);
	});

	it("rejects a peer's version and keeps the original eval result on conflicting retries", async () => {
		const { db, engine } = await ownershipFixture();
		expect(
			await recordEvalResult(db, evalResult({ harnessVersionId: "hv-peer" })),
		).toBe(false);
		expect(await recordEvalResult(db, evalResult())).toBe(true);
		expect(await recordEvalResult(db, evalResult({ score: 0.01 }))).toBe(false);
		expect(
			await recordEvalResult(db, evalResult({ harnessVersionId: "hv-1b" })),
		).toBe(false);
		expect(
			(
				await engine.query(
					"SELECT harness_version_id, score FROM harness_eval_results",
				)
			).rows,
		).toEqual([{ harness_version_id: "hv-1", score: 0.9 }]);
	});

	it("accepts an eval result retry with a new timestamp and reordered jsonb keys", async () => {
		const { db, engine } = await ownershipFixture();
		const result = evalResult({
			metadata: { runId: "r-1", outcome: "completed", source: "live-turn" },
		});
		expect(await recordEvalResult(db, result)).toBe(true);
		// Postgres jsonb returns keys sorted by length, not insertion order.
		await engine.exec(
			`UPDATE harness_eval_results SET metadata = '{"runId":"r-1","source":"live-turn","outcome":"completed"}'`,
		);
		expect(
			await recordEvalResult(db, {
				...result,
				createdAt: "2026-05-31T00:00:09.000Z",
			}),
		).toBe(true);
	});

	it("accepts a restamped eval run but rejects changes to its score or replay report", async () => {
		const { db, engine } = await ownershipFixture();
		const run = evalRun({ report: evalReport() });
		expect(await recordEvalRun(db, run)).toBe(true);
		expect(
			await recordEvalRun(db, {
				...run,
				createdAt: "2026-09-22T00:00:09.000Z",
			}),
		).toBe(true);
		expect(await recordEvalRun(db, { ...run, meanScore: 0.01 })).toBe(false);
		expect(await recordEvalRun(db, { ...run, report: evalReport(999) })).toBe(
			false,
		);
		expect(
			(
				await engine.query(
					"SELECT mean_score, (report #>> '{summary,totalCostUsdMicros}')::int AS cost FROM harness_eval_runs",
				)
			).rows,
		).toEqual([{ mean_score: 1, cost: 200 }]);
	});

	it("rejects conflicting subject replay reports", async () => {
		const { db } = await ownershipFixture();
		expect(await recordSubjectEvalRun(db, subjectEvalRun())).toBe(true);
		expect(
			await recordSubjectEvalRun(
				db,
				subjectEvalRun({ report: evalReport(999) }),
			),
		).toBe(false);
	});

	it("does not merge a caller-owned trace into a foreign bundle id", async () => {
		const { db, engine } = await ownershipFixture();
		expect(
			await recordTraceBundle(
				db,
				traceBundle({ id: "shared", artifactIds: ["victim"] }),
			),
		).toBe(true);
		expect(
			await recordTraceBundle(
				db,
				traceBundle({
					id: "shared",
					...foreignOwner,
					artifactIds: ["attacker"],
				}),
			),
		).toBe(false);
		expect(
			(
				await engine.query(
					"SELECT tedi_id, artifact_ids FROM trace_bundles WHERE id = 'shared'",
				)
			).rows[0],
		).toEqual({ tedi_id: "tedi-1", artifact_ids: ["victim"] });
	});

	it("merges same-run IDs in first-seen order without changing the pinned version", async () => {
		const { db, engine } = await ownershipFixture();
		const metadata = { bodyExecutionResult: { artifactIds: ["first"] } };
		expect(
			await recordTraceBundle(
				db,
				traceBundle({ artifactIds: ["first", "shared"], metadata }),
			),
		).toBe(true);
		expect(
			await recordTraceBundle(
				db,
				traceBundle({
					harnessVersionId: "hv-1b",
					artifactIds: ["shared", "", "last"],
				}),
			),
		).toBe(true);
		expect(
			await recordTraceBundle(
				db,
				traceBundle({ runId: "other-run", artifactIds: ["unrelated"] }),
			),
		).toBe(false);
		expect(
			(
				await engine.query(
					"SELECT harness_version_id, artifact_ids, metadata #>> '{bodyExecutionResult,artifactIds,0}' AS first_artifact FROM trace_bundles WHERE id = 'bundle-1'",
				)
			).rows[0],
		).toEqual({
			harness_version_id: "hv-1",
			artifact_ids: ["first", "shared", "last"],
			first_artifact: "first",
		});
	});

	it("lets only one ownership tuple claim a concurrently reused trace id", async () => {
		const { db, engine } = await ownershipFixture();
		const results = await Promise.all([
			recordTraceBundle(db, traceBundle()),
			recordTraceBundle(db, traceBundle(foreignOwner)),
		]);
		expect(results.toSorted()).toEqual([false, true]);
		expect(
			(await engine.query("SELECT COUNT(*)::int AS count FROM trace_bundles"))
				.rows[0],
		).toEqual({ count: 1 });
	});
});

describe("harness subject versions", () => {
	it("keeps the old version active on failure and promotes its replacement on retry", async () => {
		const { db, engine } = await ownershipFixture();
		const initial = {
			orgId: "org-1",
			components: { router: "first", template: "stable" },
		};
		const replacement = {
			...initial,
			components: { ...initial.components, router: "second" },
		};
		const { version: previous } = await ensureActiveKernelHarnessVersion(
			db,
			initial,
		);
		await engine.exec(`
			CREATE FUNCTION reject_harness_replacement() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN RAISE EXCEPTION 'reject replacement'; END;
			$$;
			CREATE TRIGGER reject_harness_version_insert
			BEFORE INSERT ON harness_subject_versions
			FOR EACH ROW EXECUTE FUNCTION reject_harness_replacement();
		`);

		await expect(
			ensureActiveKernelHarnessVersion(db, replacement),
		).rejects.toThrow();
		await expect(
			ensureActiveKernelHarnessVersion(db, {
				...initial,
				components: { template: "stable", router: "first" },
			}),
		).resolves.toMatchObject({ version: { id: previous.id }, bumped: false });

		await engine.exec(
			"DROP TRIGGER reject_harness_version_insert ON harness_subject_versions",
		);
		await ensureActiveKernelHarnessVersion(db, replacement);
		expect(
			(
				await engine.query(
					"SELECT version, parent_version_id, promotion_status FROM harness_subject_versions WHERE subject_id = 'kernel:org-1' ORDER BY version",
				)
			).rows,
		).toEqual([
			{ version: "1", parent_version_id: null, promotion_status: "promoted" },
			{
				version: "2",
				parent_version_id: previous.id,
				promotion_status: "active",
			},
		]);
	});

	it("starts the numeric sequence after a legacy non-numeric version", () => {
		expect(nextHarnessVersionString("v7")).toBe("1");
	});
});

describe("getEvalSummaryForVersion", () => {
	it("returns an empty summary when there are no results", async () => {
		const { db } = await ownershipFixture();
		expect(await getEvalSummaryForVersion(db, "hv-1")).toEqual({
			harnessVersionId: "hv-1",
			total: 0,
			passedCount: 0,
			failedCount: 0,
			latestScore: null,
			latestCreatedAt: null,
			lanes: [],
			latestPassByLane: {},
		});
	});

	it("counts all results for the version and takes the latest result per normalized lane", async () => {
		const { db, engine } = await ownershipFixture();
		await engine.exec(`
			INSERT INTO harness_eval_results
				(id, harness_version_id, tedi_id, org_id, lane, passed, score, created_at)
			VALUES
				('validation-old', 'hv-1', 'tedi-1', 'org-1', 'validation', true, 0.8, '2026-09-22T00:00:00.000Z'),
				('empty', 'hv-1', 'tedi-1', 'org-1', '', false, 0.3, '2026-09-23T00:00:00.000Z'),
				('explicit', 'hv-1', 'tedi-1', 'org-1', 'default', false, 0.4, '2026-09-24T00:00:00.000Z'),
				('null', 'hv-1', 'tedi-1', 'org-1', NULL, true, 0.9, '2026-09-25T00:00:00.000Z'),
				('validation-tied', 'hv-1', 'tedi-1', 'org-1', 'validation', true, 1.0, '2026-09-26T00:00:00.000Z'),
				('validation-latest', 'hv-1', 'tedi-1', 'org-1', 'validation', false, 0.2, '2026-09-26T00:00:00.000Z'),
				('foreign', 'hv-2', 'tedi-2', 'org-2', 'canary', true, 1.0, '2026-09-27T00:00:00.000Z');
		`);
		expect(await getEvalSummaryForVersion(db, "hv-1")).toEqual({
			harnessVersionId: "hv-1",
			total: 6,
			passedCount: 3,
			failedCount: 3,
			latestScore: 0.2,
			latestCreatedAt: "2026-09-26T00:00:00.000Z",
			lanes: ["validation", DEFAULT_EVAL_LANE],
			latestPassByLane: { validation: false, [DEFAULT_EVAL_LANE]: true },
		});
	});
});

describe("mergeTraceBundleMetadata", () => {
	it("unions body execution id arrays while letting incoming metadata fill details", () => {
		expect(
			mergeTraceBundleMetadata(
				{
					bodyExecutionResult: {
						artifactIds: ["first"],
						approvalIds: ["approval_1"],
						runtimeServices: ["think"],
						summary: null,
					},
				},
				{
					bodyExecutionResult: {
						artifactIds: ["later"],
						approvalIds: [],
						runtimeServices: ["mcp", "think"],
						summary: "done",
					},
				},
			),
		).toEqual({
			bodyExecutionResult: {
				artifactIds: ["first", "later"],
				approvalIds: ["approval_1"],
				runtimeServices: ["think", "mcp"],
				summary: "done",
			},
		});
	});

	it("merges workstation sessions and participants without erasing earlier evidence", () => {
		const workstation = { profileId: "general", workstationId: "ws_1" };
		expect(
			mergeTraceBundleMetadata(
				{
					workstation: {
						...workstation,
						leaseId: "lease_1",
						sessionIds: ["codemode_session"],
						participantIds: ["participant_cto"],
					},
				},
				{
					workstation: {
						...workstation,
						leaseId: null,
						sessionIds: ["browser_session", "codemode_session"],
						participantIds: ["participant_cpo"],
					},
				},
			),
		).toMatchObject({
			workstation: {
				leaseId: "lease_1",
				sessionIds: ["codemode_session", "browser_session"],
				participantIds: ["participant_cto", "participant_cpo"],
			},
		});
	});
});
