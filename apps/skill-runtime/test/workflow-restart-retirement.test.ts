import assert from "node:assert/strict";
import { withCoreStore } from "@tedix/db/core-store/scope";
import type { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { Hono } from "hono";
import { registerLifecycleRoutes } from "../src/routes/lifecycle";
import type { AppEnv } from "../src/control-requests";
import { loadSkillRunSnapshot } from "../src/db-runs";
import { recordWorkflowExecutionEpochStarted } from "../src/workflow-execution-epoch";
import { encodeWorkflowArtifactPathSegment } from "../src/workflow-path";
import { retireUnstartedWorkflowRestart } from "../src/workflow-restart";

type CoreFixture = Awaited<ReturnType<typeof createMigratedPostgres>> & {
	env: { CORE_STORE: "postgres"; CORE_DATABASE_URL: string };
};

async function seedRetirement({ db, engine }: CoreFixture) {
	const from = { name: "finish", count: 1, type: "do" as const };
	const accepted = JSON.stringify({
		restartId: "restart-1",
		request: { from },
		status: "accepted",
		executionEpoch: 1,
		updatedAt: "2026-07-12T00:00:00.000Z",
	});
	await engine.exec(`UPDATE skill_runs SET status = 'queued', execution_epoch = 1,
		restart_requested_at = '2026-07-12T00:00:00.000Z', restart_command_id = 'restart-1',
		started_at = '2026-07-12T00:00:00.000Z', workflow_source = 'export default {}',
		skill_doc = '', capability_manifest = '{}' WHERE id = 'run-1'`);
	await engine.query(
		`INSERT INTO skill_run_artifacts (id,run_id,path,mime_type,size_bytes,content_inline,outcome)
		 VALUES ('accepted','run-1',$1,'application/json',$2,$3,'success')`,
		[
			`controls/restarts/${encodeWorkflowArtifactPathSegment("restart-1")}.json`,
			accepted.length,
			accepted,
		],
	);
	const input = {
		db,
		runId: "run-1",
		organizationId: "org-1",
		runtimeEnvironment: "production",
		restartId: "restart-1",
		executionEpoch: 1,
		from,
		reason: "Retire only; no engine or model execution.",
		engine: { status: "errored", observedAt: new Date().toISOString() },
	};
	const row = async () =>
		(
			await engine.query(
				"SELECT status, workflow_retired_at, restart_requested_at FROM skill_runs WHERE id = 'run-1'",
			)
		).rows[0]!;
	const assertNotRetired = async () => {
		assert.equal((await row()).workflow_retired_at, null);
		assert.equal(
			(
				await engine.query(
					"SELECT id FROM skill_run_artifacts WHERE path LIKE 'controls/restart-retirements/%'",
				)
			).rows.length,
			0,
		);
	};
	return { input, row, accepted, assertNotRetired };
}

export async function checkUnstartedRestartRetirement(
	factory: (input: {
		env: unknown;
		metadata: unknown;
		ctx: { exports: unknown; waitUntil(promise: Promise<unknown>): void };
	}) => Promise<unknown>,
	createCoreFixture: (runId: string) => Promise<CoreFixture & AsyncDisposable>,
) {
	// Both fences share the core store: entry after the receipt read but before
	// the atomic Postgres batch must win.
	{
		await using core = await createCoreFixture("run-1");
		const f = await seedRetirement(core);
		const batch = core.db.batch.bind(core.db);
		core.db.batch = async (statements) => {
			core.db.batch = batch;
			await recordWorkflowExecutionEpochStarted(f.input);
			return batch(statements);
		};
		await assert.rejects(
			retireUnstartedWorkflowRestart(f.input),
			/no retirement was claimed/,
		);
		await f.assertNotRetired();
	}

	// Even an incomplete, unreadable epoch marker rules out safe retirement.
	for (const marker of ["started", "completed", "failed"]) {
		await using core = await createCoreFixture("run-1");
		const f = await seedRetirement(core);
		await core.engine.query(
			"INSERT INTO skill_run_artifacts(id,run_id,path,mime_type,size_bytes,content_inline,outcome) VALUES ('entry','run-1',$1,'application/json',1,'?','pending')",
			[`epochs/1/${marker}.json`],
		);
		await assert.rejects(
			retireUnstartedWorkflowRestart(f.input),
			/no retirement was claimed/,
			marker,
		);
		await f.assertNotRetired();
	}

	// A missing ledger leaves the run retired. The exact retry repairs the ledger
	// without calling the engine again.
	{
		await using core = await createCoreFixture("run-1");
		const f = await seedRetirement(core);
		await assert.rejects(
			retireUnstartedWorkflowRestart({
				...f.input,
				engine: { ...f.input.engine, status: "running" },
			}),
			/terminal engine read/,
		);
		await assert.rejects(
			retireUnstartedWorkflowRestart({ ...f.input, from: { name: "wrong" } }),
			/exact accepted restart receipt/,
		);
		await assert.rejects(
			retireUnstartedWorkflowRestart({
				...f.input,
				runtimeEnvironment: "staging",
			}),
			/no retirement was claimed/,
		);

		const app = new Hono<AppEnv>();
		registerLifecycleRoutes(app);
		let reads = 0;
		const env = {
			...core.env,
			ENVIRONMENT: "production",
			WORKFLOWS: {
				async get() {
					reads++;
					return {
						async status() {
							return {
								status: "errored",
								error: { message: "internal workflows error" },
							};
						},
						restart() {
							assert.fail("no restart");
						},
						terminate() {
							assert.fail("no terminate");
						},
					};
				},
			},
		};
		const body = {
			runId: "run-1",
			expectedExecutionEpoch: 1,
			restartId: "restart-1",
			from: f.input.from,
			reason: f.input.reason,
			retireUnstarted: true,
		};
		const retirementPath = "/retire-unstarted-restart";
		const call = (path = retirementPath, request: object = body) =>
			withCoreStore(env, () =>
				app.request(
					path,
					{
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify(request),
					},
					env as never,
				),
			);
		for (const [path, invalid] of [
			["/restart", body],
			[retirementPath, { ...body, retireUnstarted: false }],
			[retirementPath, { ...body, expectedExecutionEpoch: undefined }],
			[retirementPath, { ...body, abortUnknown: true }],
		] as const) {
			assert.equal((await call(path, invalid)).status, 400);
		}
		assert.equal(reads, 0);
		await f.assertNotRetired();
		assert.ok(await loadSkillRunSnapshot(core.db, f.input.runId));

		const assertPending = async () => {
			const response = await call();
			assert.equal(response.status, 503);
			assert.equal(
				((await response.json()) as { retired: boolean }).retired,
				true,
			);
			assert.equal((await f.row()).status, "queued");
		};
		await assertPending();

		// Retirement already fences the factory even though cancellation is pending.
		const background: Promise<unknown>[] = [];
		try {
			await assert.rejects(
				factory({
					env: {
						...env,
						LOADER: {
							get() {
								assert.fail("tenant loader reached");
							},
						},
					},
					metadata: {
						runId: "run-1",
						skillId: "skill-1",
						tediId: "tedi-1",
						orgId: "org-1",
					},
					ctx: {
						exports: {},
						waitUntil: (promise) => {
							background.push(promise);
						},
					},
				}),
				/missing a pinned workflow snapshot/,
			);
		} finally {
			await Promise.all(background);
		}
		for (const change of [
			{ reason: "different reason" },
			{ from: { name: "other" } },
			{ executionEpoch: 2 },
			{ organizationId: "other-org" },
			{ runtimeEnvironment: "staging" },
		]) {
			await assert.rejects(
				retireUnstartedWorkflowRestart({ ...f.input, ...change, engine: null }),
				/exact command|terminal engine read/,
				JSON.stringify(change),
			);
		}

		await core.engine.exec(`
			INSERT INTO runtime_submissions
				(phase, id,organization_id,subject_kind,subject_id,source_kind,tedi_id,run_id,status,metadata,created_at,updated_at)
			VALUES ('admitted', 'sub:run-1','org-1','tedi','tedi-1','skill_workflow','tedi-1','run-1','settled','{"workflowExecutionEpoch":0}','2026-07-12T00:00:00.000Z','2026-07-12T00:00:00.000Z');
			CREATE FUNCTION fail_submission_repair() RETURNS trigger LANGUAGE plpgsql AS $$
			BEGIN
				RAISE EXCEPTION 'injected submission storage outage';
			END $$;
			CREATE TRIGGER fail_submission_repair BEFORE UPDATE ON runtime_submissions
			FOR EACH ROW EXECUTE FUNCTION fail_submission_repair();
		`);
		await assertPending();
		await core.engine.exec(
			"DROP TRIGGER fail_submission_repair ON runtime_submissions",
		);
		const repaired = await call();
		assert.equal(repaired.status, 200);
		assert.equal((await f.row()).status, "canceled");
		assert.equal((await f.row()).restart_requested_at, null);
		assert.equal((await call()).status, 200);
		assert.equal(reads, 1);
		assert.equal(
			(
				await core.engine.query(
					"SELECT status FROM runtime_submissions WHERE id = 'sub:run-1'",
				)
			).rows[0]?.status,
			"canceled",
		);
		assert.equal(
			(
				await core.engine.query(
					"SELECT id FROM runtime_submission_attempts WHERE submission_id = 'sub:run-1'",
				)
			).rows.length,
			1,
		);
		assert.equal(
			(
				await core.engine.query(
					"SELECT content_inline FROM skill_run_artifacts WHERE id='accepted'",
				)
			).rows[0]?.content_inline,
			f.accepted,
		);
	}
}
