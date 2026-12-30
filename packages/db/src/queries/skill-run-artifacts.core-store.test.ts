import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { type DbClient } from "../client";
import { createMigratedPostgres } from "../test/test-postgres";
import { deleteRunArtifacts } from "./skill-run-artifacts";
import { getRunArtifact, listRunArtifacts } from "./artifact-reads";
import {
	listRunWorkflowCallArtifacts,
	listRunWorkflowStepArtifacts,
} from "./artifact-workflow-reads";
import { recordRunArtifact } from "./artifact-writes";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import { organizations } from "../schema-pg/tables/access";
import {
	skillEntries,
	skillRunArtifacts,
	skillRuns,
} from "../schema-pg/tables/skills";
import { tedis } from "../schema-pg/tables/tedis";
import { listWorkflowRunEpochEvidence } from "./skill-run-epochs";
const scope = { organizationId: "org" };

describe(`skill run artifacts core store: postgres`, () => {
	let db: DbClient;
	let close: () => void | Promise<void>;
	beforeAll(async () => {
		const fixture = await createMigratedPostgres();
		db = fixture.db;
		close = fixture.close;
		await db.insert(organizations).values([
			{ id: "org", name: "Org", slug: "org" },
			{ id: "other", name: "Other", slug: "other" },
		]);
		await db.insert(tedis).values({
			runtimeProfileId: "fixture-runtime",
			id: "tedi",
			organizationId: "org",
			name: "Tedi",
			slug: "tedi",
		});
		await db.insert(skillEntries).values({
			id: "skill",
			organizationId: "org",
			title: "Skill",
			content: "Procedure",
			slug: "skill",
			lifecycleState: "active",
		});
		await db.insert(skillRuns).values({
			id: "run-1",
			organizationId: "org",
			skillId: "skill",
			tediId: "tedi",
			workflowInstanceId: "run-1",
			skillRevision: 1,
			runtimeEnvironment: "development",
			status: "running",
		});
		await db.insert(skillRuns).values({
			id: "run-2",
			organizationId: "org",
			skillId: "skill",
			tediId: "tedi",
			workflowInstanceId: "run-2",
			skillRevision: 1,
			runtimeEnvironment: "development",
			status: "running",
		});
	}, 30_000);
	afterAll(async () => {
		await close?.();
	});

	it("upserts inline and R2-pointer artifacts and reads them back", async () => {
		const inline = await recordRunArtifact(db, scope, {
			runId: "run-1",
			path: "timeline.json",
			value: { step: 1 },
		});
		expect(inline.contentInline).toBe('{"step":1}');
		expect(inline.contentR2Key).toBeNull();
		expect(inline.sha256).toBe(await sha256Hex('{"step":1}'));

		// Same (runId, path) upserts in place and re-addresses the content.
		const rewritten = await recordRunArtifact(db, scope, {
			runId: "run-1",
			path: "timeline.json",
			value: { step: 2 },
		});
		expect(rewritten.id).toBe(inline.id);
		expect(rewritten.contentInline).toBe('{"step":2}');
		expect(rewritten.sha256).not.toBe(inline.sha256);

		// An R2 spill is a pointer row: no inline body, caller digest kept.
		const digest = await sha256Hex("large-body");
		const spilled = await recordRunArtifact(db, scope, {
			runId: "run-1",
			path: "evidence/blob.bin",
			value: null,
			mimeType: "application/octet-stream",
			r2Key: "run-1/bodies/blob-1",
			sizeBytes: 9,
			sha256: digest,
		});
		expect(spilled.contentInline).toBeNull();
		expect(spilled.contentR2Key).toBe("run-1/bodies/blob-1");
		expect(spilled.sizeBytes).toBe(9);
		expect(spilled.sha256).toBe(digest);

		// Re-writing the pointer path replaces the key — the upsert covers
		// R2 evidence, not just inline summaries.
		await recordRunArtifact(db, scope, {
			runId: "run-1",
			path: "evidence/blob.bin",
			value: null,
			mimeType: "application/octet-stream",
			r2Key: "run-1/bodies/blob-2",
			sizeBytes: 10,
			sha256: digest,
		});
		const read = await getRunArtifact(db, scope, "run-1", "evidence/blob.bin");
		expect(read).toMatchObject({
			id: spilled.id,
			contentR2Key: "run-1/bodies/blob-2",
			sizeBytes: 10,
			sha256: digest,
		});
		expect(await getRunArtifact(db, scope, "run-1", "missing.json")).toBeNull();
	});

	it("scopes artifact creation, replacement, reads and deletion to the run owner", async () => {
		const other = { organizationId: "other" };
		const artifact = {
			runId: "run-1",
			path: "tenant-check.json",
			value: { owner: true },
		};
		await expect(recordRunArtifact(db, other, artifact)).rejects.toThrow(
			"outside the tenant scope",
		);
		const saved = await recordRunArtifact(db, scope, artifact);
		await expect(
			recordRunArtifact(db, other, { ...artifact, value: null }),
		).rejects.toThrow("outside the tenant scope");
		expect(
			await getRunArtifact(db, other, artifact.runId, artifact.path),
		).toBeNull();
		expect(await deleteRunArtifacts(db, other, artifact.runId)).toBe(0);
		expect(
			await getRunArtifact(db, scope, artifact.runId, artifact.path),
		).toEqual(saved);
	});

	it("lists, filters and deletes a run's workflow artifacts", async () => {
		const attempt = "steps/x:alpha/1/attempts/1.json";
		const call = "epochs/3/steps/x:alpha/2/calls/1.json";
		const sleep = "steps/x:beta/sleep.json";
		const paths = [attempt, call, sleep];
		for (const path of paths) {
			await recordRunArtifact(db, scope, { runId: "run-2", path, value: {} });
		}

		const all = await listRunArtifacts(db, scope, "run-2");
		expect(all.map((row) => row.path).sort()).toEqual(paths.toSorted());

		// stepName filtering exercises the store-specific path predicate for both step layouts.
		// Step listing excludes nested call receipts unless kind=tool_call.
		const steps = await listRunWorkflowStepArtifacts(db, scope, "run-2", {
			stepName: "alpha",
		});
		expect(steps.map((row) => row.path)).toEqual([attempt]);
		const calls = await listRunWorkflowCallArtifacts(db, scope, "run-2", {
			stepName: "alpha",
		});
		expect(calls.map((row) => row.path)).toEqual([call]);
		const sleeps = await listRunWorkflowStepArtifacts(db, scope, "run-2", {
			kind: "sleep",
		});
		expect(sleeps.map((row) => row.path)).toEqual([sleep]);

		expect(await deleteRunArtifacts(db, scope, "run-2")).toBe(paths.length);
		expect(await listRunArtifacts(db, scope, "run-2")).toEqual([]);
	});

	it("reads runs in parallel and stops once each epoch's displayed failure is known", async () => {
		const runIds = ["run-restarted", "run-legacy"];
		await db.insert(skillRuns).values(
			runIds.map<typeof skillRuns.$inferInsert>((id, index) => ({
				id,
				organizationId: scope.organizationId,
				skillId: "skill",
				tediId: "tedi",
				workflowInstanceId: id,
				skillRevision: 1,
				runtimeEnvironment: "development",
				status: "failed",
				executionEpoch: index === 0 ? 1 : 0,
				error: "Failure",
			})),
		);
		const records = [
			{
				runId: "run-restarted",
				path: "outputs/x:stale.error.json",
				body: { executionEpoch: 0, error: { message: "Old final" } },
			},
			{
				runId: "run-restarted",
				path: "outputs/x:current.error.json",
				body: { executionEpoch: 1, error: { message: "Failure" } },
			},
			{
				runId: "run-restarted",
				path: "outputs/x:duplicate.error.json",
				body: { executionEpoch: 1, error: { message: "Failure" } },
			},
			{ runId: "run-restarted", path: "epochs/0/failed.json", body: {} },
			{
				runId: "run-restarted",
				path: "epochs/0/steps/x:last%20try/1/attempts/2.json",
				body: { executionEpoch: 0, error: { message: "Earlier failure" } },
			},
			{
				runId: "run-restarted",
				path: "epochs/0/steps/x:retry/1/attempts/1.json",
				body: { executionEpoch: 0, error: { message: "Retry failure" } },
			},
			{
				runId: "run-legacy",
				path: "outputs/x:legacy.error.json",
				body: { error: { message: "Failure" } },
			},
		];
		const bodies = new Map<string, string>();
		await db.insert(skillRunArtifacts).values(
			records.map<typeof skillRunArtifacts.$inferInsert>(
				({ runId, path, body }, index) => {
					const id = `${runId}/${path}`;
					const isMarker = path === "epochs/0/failed.json";
					bodies.set(id, JSON.stringify(body));
					return {
						id,
						runId,
						path,
						outcome: isMarker ? "success" : "failure",
						contentInline: isMarker ? JSON.stringify(body) : null,
						contentR2Key: isMarker ? null : id,
						createdAt: `2026-01-01T00:00:0${9 - index}Z`,
					};
				},
			),
		);
		const reads: string[] = [];
		let active = 0;
		let peak = 0;
		const bucket: Pick<R2Bucket, "get"> = {
			get: async (key) => {
				reads.push(key);
				peak = Math.max(peak, ++active);
				return {
					text: async () => {
						await Promise.resolve();
						active--;
						return bodies.get(key)!;
					},
				} as R2ObjectBody;
			},
		};
		const history = await listWorkflowRunEpochEvidence(
			db,
			scope.organizationId,
			runIds,
			bucket,
		);
		expect(history.get("run-restarted")).toEqual({
			executionEpoch: 1,
			failedStep: "current",
			previousEpochs: [
				{
					executionEpoch: 0,
					status: "failed",
					startedAt: null,
					completedAt: "2026-01-01T00:00:06Z",
					failedStep: "last try",
					error: "Earlier failure",
				},
			],
		});
		expect(history.get("run-legacy")?.failedStep).toBe("legacy");
		expect(peak).toBe(2);
		expect(reads.toSorted()).toEqual([
			"run-legacy/outputs/x:legacy.error.json",
			"run-restarted/epochs/0/steps/x:last%20try/1/attempts/2.json",
			"run-restarted/outputs/x:current.error.json",
			"run-restarted/outputs/x:stale.error.json",
		]);
	});
});
