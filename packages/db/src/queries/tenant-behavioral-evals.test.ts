import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import type { TenantBehavioralEvalRunManifest } from "@tedix/api-contract/schemas/tenant-behavioral-evals";
import { createDbClient } from "../client";
import { createD1Facade } from "../test/d1-facade";
import { schemaDdl } from "../test/schema-ddl";
import {
	tenantBehavioralEvalAssertionResults,
	tenantBehavioralEvalCaseAttempts,
	tenantBehavioralEvalCaseRuns,
	tenantBehavioralEvalDefinitions,
	tenantBehavioralEvalRevisions,
	tenantBehavioralEvalRuns,
} from "../schema/tenant-behavioral-evals";
import {
	appendTenantBehavioralEvalCaseAttempt,
	markTenantBehavioralEvalCaseAdvanceError,
	reserveTenantBehavioralEvalRetry,
	updateTenantBehavioralEvalCaseRun,
	writeTenantBehavioralEvalAssertionResults,
} from "./tenant-behavioral-evals/case-results";
import {
	createTenantBehavioralEval,
	getTenantBehavioralEval,
} from "./tenant-behavioral-evals/definitions";
import { reviseTenantBehavioralEval } from "./tenant-behavioral-evals/revisions";
import { acquireTenantBehavioralEvalRunLease } from "./tenant-behavioral-evals/run-lease";
import {
	getTenantBehavioralEvalRunDetail,
	startTenantBehavioralEvalRun,
	TenantBehavioralEvalRunConflictError,
} from "./tenant-behavioral-evals/runs";
function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`
		PRAGMA foreign_keys=ON;
		CREATE TABLE organizations (id TEXT PRIMARY KEY);
		CREATE TABLE tedis (id TEXT PRIMARY KEY, organization_id TEXT NOT NULL REFERENCES organizations(id));
		INSERT INTO organizations VALUES ('org'), ('other-org');
		INSERT INTO tedis VALUES ('tedi', 'org'), ('other-tedi', 'other-org');
	`);
	for (const table of [
		tenantBehavioralEvalDefinitions,
		tenantBehavioralEvalRevisions,
		tenantBehavioralEvalRuns,
		tenantBehavioralEvalCaseRuns,
		tenantBehavioralEvalCaseAttempts,
		tenantBehavioralEvalAssertionResults,
	])
		sqlite.exec(schemaDdl(table));
	return createDbClient(createD1Facade(sqlite));
}
const spec = {
	lane: "kernel_route_observe_v1" as const,
	cases: [
		{
			id: "one",
			input: "hello",
			assertions: [{ type: "no_effects" as const }],
		},
	],
};
const provenance = {
	manifest: {
		schemaVersion: 1,
		definitionId: "def",
		revisionId: "rev",
		revisionNumber: 1,
		specDigest: "spec-sha",
		caseIds: ["one"],
		assetTediId: "tedi",
		lane: "kernel_route_observe_v1",
		executionPolicy: "observe_only",
		modelSelection: "kernel_runtime_default",
		requestedModelRef: null,
		capturedAt: "2026-09-25T00:00:00.000Z",
	} satisfies TenantBehavioralEvalRunManifest,
	manifestDigest: "manifest-sha",
};
const runInput = {
	id: "run",
	organizationId: "org",
	definitionId: "def",
	revisionId: "rev",
	tediId: "tedi",
	idempotencyKey: "key",
	payloadDigest: "digest",
	...provenance,
	cases: spec.cases,
};

async function evalFixture() {
	const db = fixture();
	await createTenantBehavioralEval(db, {
		id: "def",
		revisionId: "rev",
		organizationId: "org",
		tediId: "tedi",
		name: "Eval",
		spec,
	});
	return db;
}

describe("tenant behavioral eval persistence", () => {
	it("seals a stalled attempt and reserves exactly one fenced retry", async () => {
		const db = await evalFixture();
		await startTenantBehavioralEvalRun(db, runInput);
		const leaseVersion = await acquireTenantBehavioralEvalRunLease(
			db,
			"org",
			"run",
			"owner",
			0,
		);
		const lease = {
			runId: "run",
			leaseToken: "owner",
			leaseVersion: leaseVersion!,
		};
		const before = (await getTenantBehavioralEvalRunDetail(db, "org", "run"))!
			.caseRuns[0]!;
		await updateTenantBehavioralEvalCaseRun(db, {
			...lease,
			id: before.id,
			patch: {
				status: "failed",
				drained: true,
				disposition: "unresolved",
				error: "mark_stalled",
				eventCursor: 2,
			},
		});
		const seal = {
			...lease,
			caseRunId: before.id,
			attemptNumber: 1,
		};
		await appendTenantBehavioralEvalCaseAttempt(db, seal);
		expect(await appendTenantBehavioralEvalCaseAttempt(db, seal)).toBe(true);
		const retry = {
			...lease,
			caseRunId: before.id,
			expectedAttemptNumber: 1,
			expectedHomeRunId: before.homeRunId,
			newHomeRunId: "retry-home-run",
		};
		expect(
			await reserveTenantBehavioralEvalRetry(db, {
				...retry,
				leaseToken: "stale",
			}),
		).toBe(false);
		await reserveTenantBehavioralEvalRetry(db, retry);
		expect(await reserveTenantBehavioralEvalRetry(db, retry)).toBe(false);
		const detail = (await getTenantBehavioralEvalRunDetail(db, "org", "run"))!;
		expect(detail.caseAttempts).toMatchObject([
			{
				attemptNumber: 1,
				homeRunId: before.homeRunId,
				disposition: "unresolved",
				error: "mark_stalled",
			},
		]);
		expect(detail.caseRuns[0]).toMatchObject({
			attemptNumber: 2,
			homeRunId: retry.newHomeRunId,
			status: "pending",
			drained: false,
			eventCursor: 0,
			disposition: null,
		});
		await updateTenantBehavioralEvalCaseRun(db, {
			...lease,
			id: before.id,
			patch: { status: "completed", drained: true, disposition: "passed" },
		});
		await appendTenantBehavioralEvalCaseAttempt(db, {
			...seal,
			attemptNumber: 2,
		});
		await markTenantBehavioralEvalCaseAdvanceError(db, {
			...lease,
			caseRunId: before.id,
			category: "timeout",
		});
		const after = (await getTenantBehavioralEvalRunDetail(db, "org", "run"))!;
		expect(after.caseRuns[0]).toMatchObject({
			disposition: "passed",
			error: null,
		});
		expect(after.caseAttempts).toMatchObject([
			{ attemptNumber: 1, disposition: "unresolved" },
			{ attemptNumber: 2, disposition: "passed" },
		]);
	});
	it("appends revisions only at the expected immutable version", async () => {
		const db = await evalFixture();
		const revision = {
			organizationId: "org",
			definitionId: "def",
			expectedVersion: 1,
			spec: {
				...spec,
				cases: [{ ...spec.cases[0]!, input: "updated prompt" }],
			},
		};
		await reviseTenantBehavioralEval(db, { ...revision, id: "rev-2" });
		expect(
			await reviseTenantBehavioralEval(db, {
				...revision,
				id: "stale",
				spec,
			}),
		).toBeUndefined();
		expect(await getTenantBehavioralEval(db, "org", "def")).toMatchObject({
			latestRevision: 2,
			revisions: [
				{ id: "rev-2", revision: 2, spec: revision.spec },
				{ id: "rev", revision: 1, spec },
			],
		});
	});
	it("replays the original run and keeps its pinned cases private to the tenant", async () => {
		const db = await evalFixture();
		await startTenantBehavioralEvalRun(db, runInput);
		const replay = await startTenantBehavioralEvalRun(db, {
			...runInput,
			id: "other",
			manifest: {
				...provenance.manifest,
				capturedAt: "2026-09-26T00:00:00.000Z",
			},
			manifestDigest: "changed",
		});
		expect(replay).toMatchObject({
			created: false,
			run: { id: "run", ...provenance },
		});
		expect(
			await getTenantBehavioralEvalRunDetail(db, "org", "run"),
		).toMatchObject({
			run: { revisionId: "rev" },
			caseRuns: [{ caseId: "one" }],
		});
		expect(
			await getTenantBehavioralEvalRunDetail(db, "other-org", "run"),
		).toBeUndefined();
	});
	it("does not persist a run with cases outside the pinned revision", async () => {
		const db = await evalFixture();
		await expect(
			startTenantBehavioralEvalRun(db, {
				...runInput,
				cases: [{ id: "unpinned-case" }],
			}),
		).rejects.toThrow("cases mismatch revision");
		expect(
			await getTenantBehavioralEvalRunDetail(db, "org", "run"),
		).toBeUndefined();
	});
	it("does not persist a run with a revision from another definition", async () => {
		const db = await evalFixture();
		await createTenantBehavioralEval(db, {
			id: "other-def",
			revisionId: "other-rev",
			organizationId: "org",
			tediId: "tedi",
			name: "Other eval",
			spec,
		});
		await expect(
			startTenantBehavioralEvalRun(db, {
				...runInput,
				revisionId: "other-rev",
			}),
		).rejects.toThrow("ownership mismatch");
		expect(
			await getTenantBehavioralEvalRunDetail(db, "org", "run"),
		).toBeUndefined();
	});
	it("allows only one of two conflicting requests racing for an idempotency key", async () => {
		const db = await evalFixture();
		const outcomes = await Promise.allSettled([
			startTenantBehavioralEvalRun(db, runInput),
			startTenantBehavioralEvalRun(db, {
				...runInput,
				id: "racing-run",
				payloadDigest: "different-digest",
			}),
		]);
		expect(outcomes).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					status: "fulfilled",
					value: expect.objectContaining({ created: true }),
				}),
				expect.objectContaining({
					status: "rejected",
					reason: expect.any(TenantBehavioralEvalRunConflictError),
				}),
			]),
		);
	});
	it("blocks lease takeover until expiry and fences the previous owner", async () => {
		const db = await evalFixture();
		await startTenantBehavioralEvalRun(db, runInput);
		const now = new Date();
		await acquireTenantBehavioralEvalRunLease(
			db,
			"org",
			"run",
			"owner-a",
			0,
			now,
		);
		expect(
			await acquireTenantBehavioralEvalRunLease(
				db,
				"org",
				"run",
				"owner-b",
				1,
				now,
			),
		).toBeUndefined();
		const detail = (await getTenantBehavioralEvalRunDetail(db, "org", "run"))!;
		const caseRunId = detail.caseRuns[0]!.id;
		const scoreWrite = {
			runId: "run",
			token: "owner-a",
			leaseVersion: 1,
			values: [assertionResult(caseRunId)],
		};
		expect(
			await writeTenantBehavioralEvalAssertionResults(db, scoreWrite),
		).toBe(true);
		expect(
			await acquireTenantBehavioralEvalRunLease(
				db,
				"org",
				"run",
				"owner-b",
				1,
				new Date(now.getTime() + 120_000),
			),
		).toBe(2);
		expect(
			await updateTenantBehavioralEvalCaseRun(db, {
				id: caseRunId,
				runId: "run",
				leaseToken: "owner-a",
				leaseVersion: 1,
				patch: { status: "enqueued" },
			}),
		).toBe(false);
		expect(
			await writeTenantBehavioralEvalAssertionResults(db, scoreWrite),
		).toBe(false);
	});
	it("persists assertion scores only for cases in the leased run", async () => {
		const db = await evalFixture();
		await startTenantBehavioralEvalRun(db, runInput);
		await startTenantBehavioralEvalRun(db, {
			...runInput,
			id: "other-run",
			idempotencyKey: "other-key",
		});
		const run = (await getTenantBehavioralEvalRunDetail(db, "org", "run"))!;
		const other = (await getTenantBehavioralEvalRunDetail(
			db,
			"org",
			"other-run",
		))!;
		const leaseVersion = await acquireTenantBehavioralEvalRunLease(
			db,
			"org",
			"run",
			"owner",
			0,
		);
		const lease = { runId: "run", token: "owner", leaseVersion: leaseVersion! };
		const foreignWrite = {
			...lease,
			values: [assertionResult(other.caseRuns[0]!.id)],
		};
		expect(
			await writeTenantBehavioralEvalAssertionResults(db, foreignWrite),
		).toBe(false);
		const otherLeaseVersion = await acquireTenantBehavioralEvalRunLease(
			db,
			"org",
			"other-run",
			"other-owner",
			0,
		);
		expect(
			await writeTenantBehavioralEvalAssertionResults(db, {
				...foreignWrite,
				runId: "other-run",
				token: "other-owner",
				leaseVersion: otherLeaseVersion!,
			}),
		).toBe(true);
		expect(
			await writeTenantBehavioralEvalAssertionResults(db, foreignWrite),
		).toBe(false);
		const score = assertionResult(run.caseRuns[0]!.id);
		await writeTenantBehavioralEvalAssertionResults(db, {
			...lease,
			values: [score],
		});
		expect(
			await getTenantBehavioralEvalRunDetail(db, "org", "run"),
		).toMatchObject({
			assertionResults: [score],
		});
	});
});

function assertionResult(caseRunId: string) {
	return {
		id: `result-${caseRunId}`,
		caseRunId,
		assertionIndex: 0,
		type: "no_effects" as const,
		passed: false,
		detail: "An effect was observed",
	};
}
