import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { skillRunArtifacts, skillRuns } from "@tedix/db/schema/cognitive";
import {
	runtimeSubmissions,
	runtimeSubmissionAttempts,
} from "@tedix/db/schema/runtime-submissions";
import { Hono } from "hono";
import { registerLifecycleRoutes } from "../src/routes/lifecycle";
import type { AppEnv } from "../src/control-requests";
import { recordWorkflowExecutionEpochStarted } from "../src/workflow-execution-epoch";
import { encodeWorkflowArtifactPathSegment } from "../src/workflow-path";
import { retireUnstartedWorkflowRestart } from "../src/workflow-restart";

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys = OFF");
	sqlite.exec(
		schemaDdl(
			skillRuns,
			skillRunArtifacts,
			runtimeSubmissions,
			runtimeSubmissionAttempts,
		),
	);
	const from = { name: "finish", count: 1, type: "do" as const };
	const accepted = JSON.stringify({
		restartId: "restart-1",
		request: { from },
		status: "accepted",
		executionEpoch: 1,
		updatedAt: "2026-07-12T00:00:00.000Z",
	});
	sqlite
		.prepare(`INSERT INTO skill_runs (id,organization_id,skill_id,tedi_id,workflow_instance_id,status,execution_epoch,restart_requested_at,restart_command_id,runtime_environment,started_at,workflow_source,skill_doc,capability_manifest)
	 VALUES ('run-1','org-1','skill-1','tedi-1','run-1','queued',1,'2026-07-12T00:00:00.000Z','restart-1','production','2026-07-12T00:00:00.000Z','export default {}','','{}')`)
		.run();
	sqlite
		.prepare(`INSERT INTO skill_run_artifacts (id,run_id,path,mime_type,size_bytes,content_inline,outcome)
	 VALUES ('accepted','run-1',?1,'application/json',?2,?3,'success')`)
		.run(
			`controls/restarts/${encodeWorkflowArtifactPathSegment("restart-1")}.json`,
			accepted.length,
			accepted,
		);
	const db = createD1Facade(sqlite);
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
	const row = () =>
		sqlite.prepare("SELECT * FROM skill_runs WHERE id='run-1'").get()!;
	const assertNotRetired = () => {
		assert.equal(row().workflow_retired_at, null);
		assert.equal(
			sqlite
				.prepare(
					"SELECT id FROM skill_run_artifacts WHERE path LIKE 'controls/restart-retirements/%'",
				)
				.get(),
			undefined,
		);
	};
	return { sqlite, db, input, row, accepted, assertNotRetired };
}

export async function checkUnstartedRestartRetirement(
	factory: (input: {
		env: unknown;
		metadata: unknown;
		ctx: { exports: unknown };
	}) => Promise<unknown>,
) {
	// Entry between the receipt read and the D1 batch must win the race.
	{
		const f = fixture();
		const batch = f.db.batch.bind(f.db);
		f.db.batch = async (statements) => {
			await recordWorkflowExecutionEpochStarted(f.input);
			return batch(statements);
		};
		await assert.rejects(
			retireUnstartedWorkflowRestart(f.input),
			/no retirement was claimed/,
		);
		f.assertNotRetired();
		f.sqlite.close();
	}

	// Even an incomplete, unreadable epoch marker rules out safe retirement.
	for (const marker of ["started", "completed", "failed"]) {
		const f = fixture();
		f.sqlite
			.prepare(
				"INSERT INTO skill_run_artifacts(id,run_id,path,mime_type,size_bytes,content_inline,outcome) VALUES ('entry','run-1',?1,'application/json',1,'?','pending')",
			)
			.run(`epochs/1/${marker}.json`);
		await assert.rejects(
			retireUnstartedWorkflowRestart(f.input),
			/no retirement was claimed/,
			marker,
		);
		f.assertNotRetired();
		f.sqlite.close();
	}

	// An INSERT failure rolls back the preceding tombstone, not just its evidence.
	{
		const f = fixture();
		f.sqlite.exec(
			"CREATE TRIGGER fail_retirement BEFORE INSERT ON skill_run_artifacts WHEN NEW.path LIKE 'controls/restart-retirements/%' BEGIN SELECT RAISE(ABORT,'injected receipt failure'); END",
		);
		await assert.rejects(
			retireUnstartedWorkflowRestart(f.input),
			/injected receipt failure/,
		);
		f.assertNotRetired();
		f.sqlite.close();
	}

	// A missing ledger leaves the run retired. The exact retry repairs the ledger
	// without calling the engine again.
	{
		const f = fixture();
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
			DB: f.db,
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
			app.request(
				path,
				{
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(request),
				},
				env as never,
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
		f.assertNotRetired();

		const assertPending = async () => {
			const response = await call();
			assert.equal(response.status, 503);
			assert.equal(
				((await response.json()) as { retired: boolean }).retired,
				true,
			);
			assert.equal(f.row().status, "queued");
		};
		await assertPending();

		// Retirement already fences the factory even though cancellation is pending.
		await assert.rejects(
			factory({
				env: {
					DB: f.db,
					ENVIRONMENT: "production",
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
				ctx: { exports: {} },
			}),
			/missing a pinned workflow snapshot/,
		);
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

		f.sqlite
			.prepare(`INSERT INTO runtime_submissions
	 (id,organization_id,subject_kind,subject_id,source_kind,tedi_id,run_id,status,metadata,created_at,updated_at)
	 VALUES ('sub:run-1','org-1','tedi','tedi-1','skill_workflow','tedi-1','run-1','settled','{"workflowExecutionEpoch":0}','2026-07-12T00:00:00.000Z','2026-07-12T00:00:00.000Z')`)
			.run();
		const prepare = f.db.prepare.bind(f.db);
		f.db.prepare = (sql) => {
			if (sql.includes("runtime_submissions"))
				throw new Error("injected submission storage outage");
			return prepare(sql);
		};
		await assertPending();
		f.db.prepare = prepare;
		const repaired = await call();
		assert.equal(repaired.status, 200);
		assert.equal(f.row().status, "canceled");
		assert.equal(f.row().restart_requested_at, null);
		assert.equal((await call()).status, 200);
		assert.equal(reads, 1);
		assert.equal(
			f.sqlite
				.prepare("SELECT status FROM runtime_submissions WHERE id='sub:run-1'")
				.get()!.status,
			"canceled",
		);
		assert.equal(
			f.sqlite
				.prepare("SELECT COUNT(*) AS n FROM runtime_submission_attempts")
				.get()!.n,
			1,
		);
		assert.equal(
			f.sqlite
				.prepare(
					"SELECT content_inline FROM skill_run_artifacts WHERE id='accepted'",
				)
				.get()!.content_inline,
			f.accepted,
		);
		f.sqlite.close();
	}
}
