import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { createMigratedPostgres } from "../test/test-postgres";
import {
	clearKernelApprovalMirrors,
	createKernelApprovalMirror,
	escalateKernelApprovalMirrors,
	listActiveKernelApprovalMirrors,
} from "./kernel-approval-mirrors";

async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES ('org-1','Org One','org-1'), ('org-2','Org Two','org-2');
		INSERT INTO tedis (id,organization_id,name,slug) VALUES ('tedi-1','org-1','Tedi','tedi');
		INSERT INTO tedi_approval_requests (
			id, tedi_id, org_id, action_type, description, payload, status,
			created_at, expires_at
		) VALUES (
			'approval-1', 'tedi-1', 'org-1', 'custom', 'Approve child', '{}',
			'pending', '2026-07-18T08:00:00.000Z', '2026-07-19T08:00:00.000Z'
		);
	`);
	return { db, engine };
}

describe("kernel Home approval mirrors — persisted lifecycle", () => {
	it("persists urgency without becoming a second approval state machine", async () => {
		const { db, engine } = await fixture();
		const base = {
			id: "home:main:child-1:approval-1",
			organizationId: "org-1",
			parentConversationId: "home:main",
			childRunId: "child-1",
			approvalRequestId: "approval-1",
			delegatedTediId: "tedi-1",
			blockedAt: "2026-07-18T08:00:00.000Z",
			escalateAt: 1_752_825_690_000,
		};
		await createKernelApprovalMirror(db, base);
		expect(
			await listActiveKernelApprovalMirrors(db, {
				organizationId: "org-1",
				parentConversationId: "home:main",
			}),
		).toMatchObject([{ id: base.id, status: "pending" }]);

		expect(
			await escalateKernelApprovalMirrors(db, {
				organizationId: "org-1",
				ids: [base.id],
				escalatedAt: "2026-07-18T08:02:00.000Z",
			}),
		).toEqual([{ id: base.id, approvalRequestId: "approval-1" }]);
		expect(
			(
				await listActiveKernelApprovalMirrors(db, {
					organizationId: "org-1",
					parentConversationId: "home:main",
				})
			)[0]?.status,
		).toBe("escalated");

		// A retry repairs a missing insert but never de-escalates an existing row.
		await createKernelApprovalMirror(db, base);
		expect(
			(
				await listActiveKernelApprovalMirrors(db, {
					organizationId: "org-1",
					parentConversationId: "home:main",
				})
			)[0]?.status,
		).toBe("escalated");

		// Canonical resolution alone suppresses a stale uncleared projection row.
		expect(
			(
				await engine.query(
					"SELECT status FROM tedi_approval_requests WHERE id='approval-1'",
				)
			).rows,
		).toEqual([{ status: "pending" }]);
		await engine.exec(
			"UPDATE tedi_approval_requests SET status = 'approved' WHERE id = 'approval-1'",
		);
		expect(
			await listActiveKernelApprovalMirrors(db, {
				organizationId: "org-1",
				parentConversationId: "home:main",
			}),
		).toEqual([]);
	});

	it("returns only the rows THIS call escalated, so a human is paged once", async () => {
		const { db } = await fixture();
		const id = "home:main:child-1:approval-1";
		const secondId = "home:main:child-2:approval-1";
		const base = {
			id,
			organizationId: "org-1",
			parentConversationId: "home:main",
			childRunId: "child-1",
			approvalRequestId: "approval-1",
			blockedAt: "2026-07-18T08:00:00.000Z",
			escalateAt: 1_752_825_690_000,
		};
		await createKernelApprovalMirror(db, base);
		await createKernelApprovalMirror(db, {
			...base,
			id: secondId,
			childRunId: "child-2",
		});

		expect(
			await escalateKernelApprovalMirrors(db, {
				organizationId: "org-2",
				ids: [id],
				escalatedAt: "2026-07-18T08:02:00.000Z",
			}),
		).toEqual([]);

		// The CAS predicate (pending + uncleared) plus `returning()` is the
		// exactly-once latch the escalation notifier pages off.
		expect(
			(
				await escalateKernelApprovalMirrors(db, {
					organizationId: "org-1",
					ids: [id, secondId, id],
					escalatedAt: "2026-07-18T08:02:00.000Z",
				})
			).sort((left, right) => left.id.localeCompare(right.id)),
		).toEqual([
			{ id, approvalRequestId: "approval-1" },
			{ id: secondId, approvalRequestId: "approval-1" },
		]);

		// A re-armed alarm or a second DO activation re-runs the same update.
		expect(
			await escalateKernelApprovalMirrors(db, {
				organizationId: "org-1",
				ids: [id],
				escalatedAt: "2026-07-18T08:04:00.000Z",
			}),
		).toEqual([]);

		// An id that was never blocked, and the empty batch, both stay silent.
		expect(
			await escalateKernelApprovalMirrors(db, {
				organizationId: "org-1",
				ids: ["home:main:child-3:approval-1"],
				escalatedAt: "2026-07-18T08:04:00.000Z",
			}),
		).toEqual([]);
		expect(
			await escalateKernelApprovalMirrors(db, {
				organizationId: "org-1",
				ids: [],
				escalatedAt: "2026-07-18T08:04:00.000Z",
			}),
		).toEqual([]);
	});

	it("never escalates a cleared row", async () => {
		const { db } = await fixture();
		const id = "home:main:child-1:approval-1";
		await createKernelApprovalMirror(db, {
			id,
			organizationId: "org-1",
			parentConversationId: "home:main",
			childRunId: "child-1",
			approvalRequestId: "approval-1",
			blockedAt: "2026-07-18T08:00:00.000Z",
			escalateAt: 1_752_825_690_000,
		});
		await clearKernelApprovalMirrors(db, {
			organizationId: "org-1",
			parentConversationId: "home:main",
			childRunId: "child-1",
			clearedAt: "2026-07-18T08:01:00.000Z",
		});

		expect(
			await escalateKernelApprovalMirrors(db, {
				organizationId: "org-1",
				ids: [id],
				escalatedAt: "2026-07-18T08:02:00.000Z",
			}),
		).toEqual([]);
	});

	it("clears idempotently and isolates organization and conversation reads", async () => {
		const { db, engine } = await fixture();
		const id = "home:main:child-1:approval-1";
		await createKernelApprovalMirror(db, {
			id,
			organizationId: "org-1",
			parentConversationId: "home:main",
			childRunId: "child-1",
			approvalRequestId: "approval-1",
			blockedAt: "2026-07-18T08:00:00.000Z",
			escalateAt: 1_752_825_690_000,
		});
		expect(
			await listActiveKernelApprovalMirrors(db, {
				organizationId: "org-2",
				parentConversationId: "home:main",
			}),
		).toEqual([]);
		expect(
			await listActiveKernelApprovalMirrors(db, {
				organizationId: "org-1",
				parentConversationId: "home:other",
			}),
		).toEqual([]);

		for (let attempt = 0; attempt < 2; attempt++) {
			await clearKernelApprovalMirrors(db, {
				organizationId: "org-1",
				parentConversationId: "home:main",
				childRunId: "child-1",
				clearedAt: "2026-07-18T08:03:00.000Z",
			});
		}
		expect(
			(
				await engine.query(
					"SELECT cleared_at FROM kernel_home_approval_mirrors WHERE id=$1",
					[id],
				)
			).rows,
		).toEqual([{ cleared_at: "2026-07-18T08:03:00.000Z" }]);
		expect(
			await listActiveKernelApprovalMirrors(db, {
				organizationId: "org-1",
				parentConversationId: "home:main",
			}),
		).toEqual([]);
	});
});
