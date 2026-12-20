import {
	createMigratedPostgres,
	type PostgresTestEngine,
} from "../test/test-postgres";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vite-plus/test";
import {
	AppendOnlyApprovalRecordConflictError,
	ApprovalSimulationScopeError,
	listApprovalExecutionReceiptPage,
	listApprovalExecutionReceipts,
	recordApprovalExecutionReceipt,
} from "./approval-simulations";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`INSERT INTO organizations (id, name, slug) VALUES ('org-1', 'org-1', 'org-1'), ('org-2', 'org-2', 'org-2');
		INSERT INTO tedis (id, organization_id, name, slug) VALUES
			('tedi-org-1','org-1','First reviewer','first-reviewer'),
			('tedi-org-2','org-2','Second reviewer','second-reviewer');
`);
	return { db, engine };
}

async function seedApproval(
	engine: PostgresTestEngine,
	input: { id: string; organizationId: string },
) {
	await engine.query(
		`INSERT INTO tedi_approval_requests
			(id, tedi_id, org_id, action_type, description, payload, status, created_at, expires_at)
			VALUES ($1, $2, $3, 'custom', 'test', '{}', 'pending', '2026-09-03T00:00:00.000Z', '2026-09-04T00:00:00.000Z')`,
		[input.id, `tedi-${input.organizationId}`, input.organizationId],
	);
}

describe("bounded approval provenance reads", () => {
	it("paginates timestamp ties without losing records, scopes receipts, and makes no writes", async () => {
		const { engine, db } = await fixture();
		await seedApproval(engine, {
			id: "approval-parent",
			organizationId: "org-1",
		});
		await seedApproval(engine, {
			id: "approval-foreign",
			organizationId: "org-2",
		});
		for (const id of ["c", "a", "b"]) {
			await recordApprovalExecutionReceipt(db, {
				id,
				organizationId: "org-1",
				approvalRequestId: "approval-parent",
				idempotencyKey: id,
				canonicalInputHash: "sha256:input",
				recordHash: id,
				baselineFenceOutcome: "not_checked",
				outcome: "succeeded",
				observedResult: { id },
				providerReceiptRefs: [],
				executedAt: "2026-10-02T00:00:00Z",
				createdAt: "2026-10-02T00:00:00Z",
			});
		}
		await recordApprovalExecutionReceipt(db, {
			id: "foreign-receipt",
			organizationId: "org-2",
			approvalRequestId: "approval-foreign",
			idempotencyKey: "foreign",
			canonicalInputHash: "sha256:foreign",
			recordHash: "sha256:foreign-receipt",
			baselineFenceOutcome: "not_checked",
			outcome: "failed",
			observedError: { code: "DENIED", message: "foreign error" },
			providerReceiptRefs: [],
			executedAt: "2026-10-02T00:00:00Z",
			createdAt: "2026-10-02T00:00:00Z",
		});
		const readOnly = async () =>
			(
				await engine.query(
					"SELECT txid_current_if_assigned() AS transaction_id",
				)
			).rows;
		await engine.exec("BEGIN READ ONLY");
		const scope = {
			organizationId: "org-1",
			approvalRequestId: "approval-parent",
		};
		const receipts = await listApprovalExecutionReceiptPage(db, scope, {
			limit: 1,
		});
		expect(receipts.records.map((record) => record.id)).toEqual(["a"]);
		const remainingReceipts = await listApprovalExecutionReceiptPage(
			db,
			scope,
			{ limit: 2, cursor: receipts.nextCursor! },
		);
		expect(remainingReceipts.records.map((record) => record.id)).toEqual([
			"b",
			"c",
		]);
		expect(remainingReceipts.nextCursor).toBeNull();
		expect(
			await listApprovalExecutionReceiptPage(
				db,
				{ ...scope, approvalRequestId: "approval-foreign" },
				{ limit: 25 },
			),
		).toEqual({ records: [], nextCursor: null });
		await expect(
			listApprovalExecutionReceiptPage(db, scope, { limit: 26 }),
		).rejects.toThrow("page limit");
		expect(await readOnly()).toEqual([{ transaction_id: null }]);
		await engine.exec("COMMIT");
	});

	it("contains no update or delete persistence path", () => {
		const source = readFileSync(
			join(dirname(fileURLToPath(import.meta.url)), "approval-simulations.ts"),
			"utf8",
		);
		assert.doesNotMatch(source, /\.update\(|\.delete\(/);
	});
});

describe("immutable execution receipts", () => {
	it("converges exact retries and rejects idempotency-key content drift", async () => {
		const { engine, db } = await fixture();
		await seedApproval(engine, {
			id: "approval-parent",
			organizationId: "org-1",
		});
		const input = {
			id: "receipt-1",
			organizationId: "org-1",
			approvalRequestId: "approval-parent",
			idempotencyKey: "execute:approval-parent:attempt-1",
			canonicalInputHash: "sha256:input",
			recordHash: "sha256:receipt",
			baselineFenceOutcome: "matched" as const,
			outcome: "succeeded" as const,
			observedResult: { providerId: "provider-1" },
			providerReceiptRefs: [{ provider: "example", ref: "provider-1" }],
			executedAt: "2026-09-03T04:00:00.000Z",
			createdAt: "2026-09-03T04:00:00.000Z",
		};
		const first = await recordApprovalExecutionReceipt(db, input);
		await expect(
			recordApprovalExecutionReceipt(db, {
				...input,
				id: "receipt-stale",
				idempotencyKey: "execute:approval-parent:stale",
				baselineFenceOutcome: "stale",
			}),
		).rejects.toThrow(
			"A stale baseline fence cannot produce a successful receipt",
		);
		await expect(
			recordApprovalExecutionReceipt(db, {
				...input,
				id: "receipt-cross-org",
				organizationId: "org-2",
			}),
		).rejects.toBeInstanceOf(ApprovalSimulationScopeError);
		const retry = await recordApprovalExecutionReceipt(db, {
			...input,
			id: "receipt-retry",
		});
		expect(retry.id).toBe(first.id);
		await expect(
			recordApprovalExecutionReceipt(db, {
				...input,
				id: "receipt-drift",
				recordHash: "sha256:different-receipt",
			}),
		).rejects.toBeInstanceOf(AppendOnlyApprovalRecordConflictError);
		expect(
			(
				await listApprovalExecutionReceipts(db, {
					organizationId: "org-1",
					approvalRequestId: "approval-parent",
				})
			).map((row) => row.id),
		).toEqual(["receipt-1"]);
		expect(
			await listApprovalExecutionReceipts(db, {
				organizationId: "org-2",
				approvalRequestId: "approval-parent",
			}),
		).toEqual([]);
	});
});
