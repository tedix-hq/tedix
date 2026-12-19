import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { listApprovalExecutionReceipts } from "@tedix/db/queries/approval-simulations";
import { createApprovalRequest } from "@tedix/db/queries/approvals/create";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals/resolve";
import {
	createProvisionalOutcome,
	getProvisionalOutcomeById,
} from "@tedix/db/queries/provisional-outcomes";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import {
	executeApprovedProvisionalPromotion,
	provisionalOutcomeRecordHash,
} from "./provisional-outcome-promotion";

function setup() {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(
		"INSERT INTO organizations(id,name,slug) VALUES ('org-1','Example','example')",
	);
	return createDbClient(createD1Facade(sqlite));
}

async function seed(
	status: "approved" | "rejected",
	version: "v1" | "v2" = "v2",
) {
	const db = setup();
	const outcome = await createProvisionalOutcome(db, {
		id: "outcome-1",
		tediId: "tedi-1",
		orgId: "org-1",
		conversationId: "conversation-1",
		runId: "run-1",
		kind: "configuration_proposal",
		title: "Proposed timeout",
		payload: { timeoutSeconds: 30 },
		createdAt: "2026-09-03T00:00:00.000Z",
	});
	const hash = await provisionalOutcomeRecordHash(outcome);
	await createApprovalRequest(db, {
		id: "approval-1",
		tediId: outcome.tediId,
		orgId: outcome.orgId,
		actionType: "provisional_outcome_promotion",
		description: "Promote proposed timeout",
		payload:
			version === "v2"
				? {
						kind: "provisional_outcome_promotion_v2",
						provisionalOutcomeId: outcome.id,
						provisionalOutcomeHash: hash,
					}
				: {
						kind: "provisional_outcome_promotion_v1",
						provisionalOutcomeId: outcome.id,
					},
		createdAt: "2026-09-03T00:01:00.000Z",
		expiresAt: "2099-09-04T00:01:00.000Z",
	});
	const approval = await resolveApprovalRequest(db, "approval-1", {
		status,
		resolvedBy: "user-1",
	});
	if (!approval) throw new Error("expected approval resolution");
	return { approval, db };
}

describe("approved provisional outcome execution", () => {
	it("promotes only after approval and writes one idempotent observed receipt", async () => {
		const { approval, db } = await seed("approved");
		const first = await executeApprovedProvisionalPromotion(db, {
			approval,
			actorId: "user-1",
		});
		const retry = await executeApprovedProvisionalPromotion(db, {
			approval,
			actorId: "user-1",
		});

		expect(first).toMatchObject({ replayed: false });
		expect(retry).toMatchObject({ replayed: true });
		expect((await getProvisionalOutcomeById(db, "outcome-1"))?.state).toBe(
			"promoted",
		);
		const receipts = await listApprovalExecutionReceipts(db, {
			organizationId: "org-1",
			approvalRequestId: "approval-1",
		});
		expect(receipts).toHaveLength(1);
		expect(receipts[0]).toMatchObject({
			baselineFenceOutcome: "matched",
			outcome: "succeeded",
			providerReceiptRefs: [],
			observedResult: {
				provisionalOutcomeId: "outcome-1",
				state: "promoted",
			},
		});
	});

	it("does not promote or write a receipt after rejection", async () => {
		const { approval, db } = await seed("rejected");
		expect(
			await executeApprovedProvisionalPromotion(db, {
				approval,
				actorId: "user-1",
			}),
		).toBeNull();
		expect((await getProvisionalOutcomeById(db, "outcome-1"))?.state).toBe(
			"provisional",
		);
		expect(
			await listApprovalExecutionReceipts(db, {
				organizationId: "org-1",
				approvalRequestId: "approval-1",
			}),
		).toEqual([]);
	});

	it("fails closed for approved legacy requests without an immutable hash", async () => {
		const { approval, db } = await seed("approved", "v1");
		expect(
			await executeApprovedProvisionalPromotion(db, {
				approval,
				actorId: "user-1",
			}),
		).toBeNull();
		expect((await getProvisionalOutcomeById(db, "outcome-1"))?.state).toBe(
			"provisional",
		);
		expect(
			await listApprovalExecutionReceipts(db, {
				organizationId: "org-1",
				approvalRequestId: "approval-1",
			}),
		).toEqual([]);
	});
});
