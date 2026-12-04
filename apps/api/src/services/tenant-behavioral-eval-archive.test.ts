import { DatabaseSync } from "node:sqlite";
import { createDbClient } from "@tedix/db/client";
import { getTenantBehavioralEvalRunDetail } from "@tedix/db/queries/tenant-behavioral-evals";
import {
	tenantBehavioralEvalAssertionResults,
	tenantBehavioralEvalCaseAttempts,
	tenantBehavioralEvalCaseRuns,
	tenantBehavioralEvalDefinitions,
	tenantBehavioralEvalRevisions,
	tenantBehavioralEvalRuns,
} from "@tedix/db/schema/tenant-behavioral-evals";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	archiveTenantBehavioralEvalRunBody,
	resolveTenantBehavioralEvalRun,
	resolveTenantBehavioralEvalRunDetail,
} from "./tenant-behavioral-eval-archive";

const receipt = {
	schemaVersion: 1,
	source: "home_terminal_metadata",
	observedProvider: "p",
	observedModel: "m",
	inputTokens: 3,
	outputTokens: 4,
	reasoningTokens: null,
	harnessVersionId: "hv",
	traceBundleId: "tb",
	routerVersion: "r1",
	durationMs: 12,
} as const;
const manifest = {
	schemaVersion: 1,
	definitionId: "def",
	revisionId: "rev",
	revisionNumber: 1,
	specDigest: "spec",
	caseIds: ["case"],
	assetTediId: "tedi",
	lane: "kernel_route_observe_v1",
	executionPolicy: "observe_only",
	modelSelection: "kernel_runtime_default",
	requestedModelRef: null,
	capturedAt: "2026-09-25T00:00:00.000Z",
} as const;

function fixture(status: "completed" | "running" = "completed") {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	for (const table of [
		tenantBehavioralEvalRuns,
		tenantBehavioralEvalCaseRuns,
		tenantBehavioralEvalCaseAttempts,
		tenantBehavioralEvalAssertionResults,
	])
		sqlite.exec(schemaDdl(table));
	const db = createDbClient(createD1Facade(sqlite));
	const run = sqlite.prepare(
		`INSERT INTO tenant_behavioral_eval_runs (id, organization_id, definition_id, revision_id, tedi_id, status, version, idempotency_key, payload_digest, manifest, manifest_digest, passed, created_at, updated_at)
		 VALUES ('run-1','org-a','def','rev','tedi','${status}',3,'k','p',?, 'manifest-sha', ${status === "completed" ? 1 : "NULL"}, 'now', 'now')`,
	);
	run.run(JSON.stringify(manifest));
	sqlite
		.prepare(
			`INSERT INTO tenant_behavioral_eval_case_runs (id, run_id, case_id, home_run_id, status, drained, disposition, execution_receipt, created_at, updated_at)
			 VALUES ('cr-1','run-1','case','home','${status}',${status === "completed" ? 1 : 0},${status === "completed" ? "'passed'" : "NULL"},?, 'now', 'now')`,
		)
		.run(JSON.stringify(receipt));
	sqlite
		.prepare(
			`INSERT INTO tenant_behavioral_eval_case_attempts (id, case_run_id, attempt_number, home_run_id, status, disposition, event_cursor, execution_receipt, created_at)
			 VALUES ('cr-1:1','cr-1',1,'home','completed','passed',4,?, 'now')`,
		)
		.run(JSON.stringify(receipt));
	sqlite
		.prepare(
			`INSERT INTO tenant_behavioral_eval_assertion_results (id, case_run_id, assertion_index, type, passed, detail, created_at)
			 VALUES ('ar-1','cr-1',0,'route_is',1,'route answer observed ☺', 'now')`,
		)
		.run();
	const bucketObjects = new Map<string, Uint8Array<ArrayBuffer>>();
	const get = vi.fn(async (key: string) => {
		const body = bucketObjects.get(key);
		return body
			? { size: body.byteLength, arrayBuffer: async () => body.slice().buffer }
			: null;
	});
	const put = vi.fn(async (key: string, body: Uint8Array<ArrayBuffer>) => {
		bucketObjects.set(key, body.slice());
	});
	return {
		sqlite,
		db,
		bucket: { get, put } as unknown as R2Bucket,
		bucketObjects,
		get,
		put,
	};
}

describe("tenant behavioral eval run archive", () => {
	it("archives a completed run family and resolves it with tenant isolation", async () => {
		const { sqlite, db, bucket, bucketObjects, get, put } = fixture();
		const scope = { organizationId: "org-a", runId: "run-1" };

		await expect(
			archiveTenantBehavioralEvalRunBody(db, bucket, {
				...scope,
				organizationId: "org-b",
			}),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(put).not.toHaveBeenCalled();

		const receipt1 = await archiveTenantBehavioralEvalRunBody(
			db,
			bucket,
			scope,
		);
		const key = `tenant-behavioral-eval-runs/v1/org-a/tedi/${receipt1.sha256}.json`;
		expect(bucketObjects.has(key)).toBe(true);
		expect(
			sqlite
				.prepare(
					"SELECT archive_body_sha256, archive_body_bytes FROM tenant_behavioral_eval_runs",
				)
				.get(),
		).toMatchObject({
			archive_body_sha256: receipt1.sha256,
			archive_body_bytes: receipt1.bytes,
		});

		// Replay is idempotent.
		await expect(
			archiveTenantBehavioralEvalRunBody(db, bucket, scope),
		).resolves.toEqual(receipt1);

		// Inline bodies are ignored once archived; linkage stays from the database.
		sqlite.exec(
			"UPDATE tenant_behavioral_eval_runs SET manifest = NULL; UPDATE tenant_behavioral_eval_case_runs SET execution_receipt = NULL; UPDATE tenant_behavioral_eval_case_attempts SET execution_receipt = NULL; UPDATE tenant_behavioral_eval_assertion_results SET detail = ''",
		);
		const detail = (await getTenantBehavioralEvalRunDetail(
			db,
			"org-a",
			"run-1",
		))!;
		get.mockClear();
		const resolved = await resolveTenantBehavioralEvalRunDetail(bucket, detail);
		expect(get).toHaveBeenCalledExactlyOnceWith(key);
		expect(resolved.run.manifest).toEqual(manifest);
		expect(resolved.run.manifestDigest).toBe("manifest-sha");
		expect(resolved.caseRuns[0]!.executionReceipt).toEqual(receipt);
		expect(resolved.caseAttempts[0]).toMatchObject({
			id: "cr-1:1",
			caseRunId: "cr-1",
			executionReceipt: receipt,
		});
		expect(resolved.assertionResults[0]!.detail).toBe(
			"route answer observed ☺",
		);
		await expect(
			resolveTenantBehavioralEvalRun(bucket, detail.run),
		).resolves.toMatchObject({ manifest });

		// A row from another tenant cannot read this object by digest.
		await expect(
			resolveTenantBehavioralEvalRun(bucket, {
				...detail.run,
				organizationId: "org-b",
			}),
		).rejects.toThrow("archive object is missing");

		// Extra or missing linked rows fail closed.
		await expect(
			resolveTenantBehavioralEvalRunDetail(bucket, {
				...detail,
				caseAttempts: [],
			}),
		).rejects.toThrow("linkage mismatch");

		// Corruption and loss fail closed.
		bucketObjects.set(key, new Uint8Array(receipt1.bytes));
		await expect(
			resolveTenantBehavioralEvalRunDetail(bucket, detail),
		).rejects.toThrow("digest mismatch");
		bucketObjects.delete(key);
		await expect(
			resolveTenantBehavioralEvalRunDetail(bucket, detail),
		).rejects.toThrow("archive object is missing");
	});

	it("leaves unarchived runs inline and refuses an incomplete run", async () => {
		const { db, bucket, get, put } = fixture("running");
		await expect(
			archiveTenantBehavioralEvalRunBody(db, bucket, {
				organizationId: "org-a",
				runId: "run-1",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(put).not.toHaveBeenCalled();
		const detail = (await getTenantBehavioralEvalRunDetail(
			db,
			"org-a",
			"run-1",
		))!;
		await expect(
			resolveTenantBehavioralEvalRunDetail(bucket, detail),
		).resolves.toBe(detail);
		expect(get).not.toHaveBeenCalled();
	});

	it("does not publish when the run changes during archive", async () => {
		const { sqlite, db, bucket, put } = fixture();
		const stored = put.getMockImplementation()!;
		put.mockImplementationOnce(async (key: string, body: Uint8Array) => {
			await stored(key, body as Uint8Array<ArrayBuffer>);
			sqlite.exec("UPDATE tenant_behavioral_eval_runs SET version = 4");
		});
		await expect(
			archiveTenantBehavioralEvalRunBody(db, bucket, {
				organizationId: "org-a",
				runId: "run-1",
			}),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(
			sqlite
				.prepare("SELECT archive_body_sha256 FROM tenant_behavioral_eval_runs")
				.get(),
		).toEqual({ archive_body_sha256: null });
	});
});
