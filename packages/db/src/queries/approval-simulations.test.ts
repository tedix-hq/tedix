import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "vite-plus/test";
import { createDbQueryClient } from "../query-client";
import { createD1Facade } from "../test/d1-facade";
import {
	AppendOnlyApprovalRecordConflictError,
	ApprovalSimulationScopeError,
	hasApprovalProvenanceRequest,
	listApprovalExecutionReceiptPage,
	listApprovalExecutionReceipts,
	recordApprovalExecutionReceipt,
} from "./approval-simulations";

function fixture() {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec(`
		CREATE TABLE tedi_approval_requests (
			id TEXT PRIMARY KEY,
			tedi_id TEXT NOT NULL,
			org_id TEXT NOT NULL,
			action_type TEXT NOT NULL,
			description TEXT NOT NULL,
			payload TEXT NOT NULL,
			status TEXT NOT NULL,
			created_at TEXT NOT NULL,
			expires_at TEXT NOT NULL,
			resolved_at TEXT,
			resolved_by TEXT,
			resolution TEXT,
			workflow_id TEXT
		);
		CREATE TABLE tedi_approval_execution_receipts (
			id TEXT PRIMARY KEY,
			organization_id TEXT NOT NULL,
			approval_request_id TEXT NOT NULL,
			idempotency_key TEXT NOT NULL,
			canonical_input_hash TEXT NOT NULL,
			record_hash TEXT NOT NULL,
			baseline_fence_outcome TEXT NOT NULL,
			outcome TEXT NOT NULL,
			observed_result TEXT,
			observed_error TEXT,
			provider_receipt_refs TEXT NOT NULL,
			executed_at TEXT NOT NULL,
			created_at TEXT NOT NULL
		);
		CREATE UNIQUE INDEX uniq_approval_execution_receipt_idempotency
			ON tedi_approval_execution_receipts
			(organization_id, approval_request_id, idempotency_key);
	`);
	return { sqlite, db: createDbQueryClient(createD1Facade(sqlite)) };
}

function seedApproval(
	sqlite: DatabaseSync,
	input: { id: string; organizationId: string },
) {
	sqlite
		.prepare(
			`INSERT INTO tedi_approval_requests
			(id, tedi_id, org_id, action_type, description, payload, status, created_at, expires_at)
			VALUES (?, ?, ?, 'custom', 'test', '{}', 'pending', '2026-09-03T00:00:00.000Z', '2026-09-04T00:00:00.000Z')`,
		)
		.run(input.id, `tedi-${input.organizationId}`, input.organizationId);
}

describe("bounded approval provenance reads", () => {
	it("paginates timestamp ties without losing records, scopes receipts, and makes no writes", async () => {
		const { sqlite, db } = fixture();
		seedApproval(sqlite, { id: "approval-parent", organizationId: "org-1" });
		seedApproval(sqlite, { id: "approval-foreign", organizationId: "org-2" });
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
		const before = sqlite.prepare("SELECT total_changes() AS count").get();
		const scope = {
			organizationId: "org-1",
			approvalRequestId: "approval-parent",
		};
		expect(await hasApprovalProvenanceRequest(db, scope)).toBe(true);
		expect(
			await hasApprovalProvenanceRequest(db, {
				...scope,
				approvalRequestId: "approval-foreign",
			}),
		).toBe(false);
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
		expect(sqlite.prepare("SELECT total_changes() AS count").get()).toEqual(
			before,
		);
		sqlite.close();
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
		const { sqlite, db } = fixture();
		seedApproval(sqlite, { id: "approval-parent", organizationId: "org-1" });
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
