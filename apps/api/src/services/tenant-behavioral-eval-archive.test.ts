import { getTenantBehavioralEvalRunDetail } from "@tedix/db/queries/tenant-behavioral-evals/runs";
import {
	tenantBehavioralEvalAssertionResults,
	tenantBehavioralEvalCaseAttempts,
	tenantBehavioralEvalCaseRuns,
	tenantBehavioralEvalRuns,
} from "@tedix/db/schema/tenant-behavioral-evals";
import { describe, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../test/core-postgres";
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

async function fixture(status: "completed" | "running" = "completed") {
	const { db, engine } = await migratedCoreFixture();
	await seedCoreOrganizations(db, "org-a", "org-b");
	await seedCoreTedi(db, "org-a", "tedi");
	await engine.exec(
		`INSERT INTO tenant_behavioral_eval_definitions (id, organization_id, tedi_id, name) VALUES ('def','org-a','tedi','Definition');
		 INSERT INTO tenant_behavioral_eval_revisions (id, organization_id, definition_id, revision, spec) VALUES ('rev','org-a','def',1,'{}')`,
	);
	await engine.query(
		`INSERT INTO tenant_behavioral_eval_runs (id, organization_id, definition_id, revision_id, tedi_id, status, version, idempotency_key, payload_digest, manifest, manifest_digest, passed, created_at, updated_at)
		 VALUES ('run-1','org-a','def','rev','tedi','${status}',3,'k','p',$1, 'manifest-sha', ${status === "completed" ? "true" : "NULL"}, 'now', 'now')`,
		[JSON.stringify(manifest)],
	);
	await engine.query(
		`INSERT INTO tenant_behavioral_eval_case_runs (id, run_id, case_id, home_run_id, status, drained, disposition, execution_receipt, created_at, updated_at)
		 VALUES ('cr-1','run-1','case','home','${status}',${status === "completed"},${status === "completed" ? "'passed'" : "NULL"},$1, 'now', 'now')`,
		[JSON.stringify(receipt)],
	);
	await engine.query(
		`INSERT INTO tenant_behavioral_eval_case_attempts (id, case_run_id, attempt_number, home_run_id, status, disposition, event_cursor, execution_receipt, created_at)
		 VALUES ('cr-1:1','cr-1',1,'home','completed','passed',4,$1, 'now')`,
		[JSON.stringify(receipt)],
	);
	await engine.exec(
		`INSERT INTO tenant_behavioral_eval_assertion_results (id, case_run_id, assertion_index, type, passed, detail, created_at)
		 VALUES ('ar-1','cr-1',0,'route_is',true,'route answer observed ☺', 'now')`,
	);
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
		engine,
		db,
		bucket: { get, put } as unknown as R2Bucket,
		bucketObjects,
		get,
		put,
	};
}

describe("tenant behavioral eval run archive", () => {
	it("archives a completed run family and resolves it with tenant isolation", async () => {
		const { engine, db, bucket, bucketObjects, get, put } = await fixture();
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
			(
				await engine.query(
					"SELECT archive_body_sha256, archive_body_bytes::int FROM tenant_behavioral_eval_runs",
				)
			).rows,
		).toEqual([
			{
				archive_body_sha256: receipt1.sha256,
				archive_body_bytes: receipt1.bytes,
			},
		]);

		// Replay is idempotent.
		await expect(
			archiveTenantBehavioralEvalRunBody(db, bucket, scope),
		).resolves.toEqual(receipt1);

		// Inline bodies are ignored once archived; linkage stays from the database.
		await engine.exec(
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
});
