import { describe, expect, it } from "vite-plus/test";
import {
	KERNEL_RECONCILIATION_METADATA_KEY,
	type LedgerApprovalRow,
	type LedgerRunRow,
	MAX_LEDGER_ACTIONS_PER_SWEEP,
	parseLedgerTimestamp,
	planRunReconciliation,
	STALL_QUEUED_MS,
	STALL_RUNNING_MS,
	terminalChildOutcomeFromStatus,
} from "./progress-ledger";

const CONVERSATION_ID = "home:main";
/** Fixed "now" for determinism (UTC). */
const NOW = Date.parse("2026-06-11T12:00:00.000Z");

function iso(msAgo: number): string {
	return new Date(NOW - msAgo).toISOString();
}

function run(input: Partial<LedgerRunRow>): LedgerRunRow {
	return {
		id: input.id ?? "run-1",
		conversationId: input.conversationId ?? CONVERSATION_ID,
		status: input.status ?? "running",
		createdAt: input.createdAt ?? iso(60 * 60 * 1000),
		updatedAt: input.updatedAt ?? iso(0),
		childRunId: input.childRunId ?? null,
		delegatedTediId: input.delegatedTediId ?? null,
		metadata: input.metadata ?? null,
	};
}

function plan(
	runs: LedgerRunRow[],
	approvals: Array<LedgerApprovalRow> = [],
	now = NOW,
) {
	return planRunReconciliation({
		runs,
		approvals: new Map(approvals.map((approval) => [approval.id, approval])),
		now,
	});
}

describe("parseLedgerTimestamp", () => {
	it("parses D1 CURRENT_TIMESTAMP format as UTC regardless of host zone", () => {
		expect(parseLedgerTimestamp("2026-06-11 12:00:00")).toBe(NOW);
	});
});

describe("planRunReconciliation — stalled running runs", () => {
	it("takes no action on a fresh running run", () => {
		expect(
			plan([run({ status: "running", updatedAt: iso(60 * 1000) })]),
		).toEqual([]);
	});

	it("marks a stale running run with no child as stalled (failed)", () => {
		const actions = plan([
			run({ status: "running", updatedAt: iso(STALL_RUNNING_MS + 1) }),
		]);
		expect(actions).toHaveLength(1);
		expect(actions[0]).toMatchObject({
			kind: "mark_stalled",
			runId: "run-1",
			expectedStatus: "running",
			patchStatus: "failed",
			eventKind: "run.failed",
			approvalRequestId: null,
		});
	});

	it("skips a stale running run WITH a childRunId (child reconciliation owns it)", () => {
		expect(
			plan([
				run({
					status: "running",
					updatedAt: iso(STALL_RUNNING_MS + 1),
					childRunId: "child-1",
				}),
			]),
		).toEqual([]);
	});

	it("never re-processes a run already carrying the reconciliation marker", () => {
		expect(
			plan([
				run({
					status: "running",
					updatedAt: iso(STALL_RUNNING_MS + 1),
					metadata: {
						[KERNEL_RECONCILIATION_METADATA_KEY]: {
							action: "mark_stalled",
							at: iso(0),
						},
					},
				}),
			]),
		).toEqual([]);
	});

	it("takes no action when updatedAt is unparseable (when in doubt, no action)", () => {
		expect(plan([run({ status: "running", updatedAt: "garbage" })])).toEqual(
			[],
		);
		expect(plan([run({ status: "running", updatedAt: null })])).toEqual([]);
	});
});

describe("planRunReconciliation — queued runs", () => {
	it("marks a stale queued run with no child/delegation as stalled", () => {
		const actions = plan([
			run({ status: "queued", updatedAt: iso(STALL_QUEUED_MS + 1) }),
		]);
		expect(actions).toHaveLength(1);
		expect(actions[0]).toMatchObject({
			kind: "mark_stalled",
			expectedStatus: "queued",
			patchStatus: "failed",
			eventKind: "run.failed",
		});
	});

	it("skips a stale queued run with delegation metadata", () => {
		for (const metadata of [
			{ delegationWorkOrder: { goal: "x" } },
			{ homePlan: { steps: [] } },
			{ delegatedTediId: "tedi-1" },
		]) {
			expect(
				plan([
					run({
						status: "queued",
						updatedAt: iso(STALL_QUEUED_MS + 1),
						metadata,
					}),
				]),
			).toEqual([]);
		}
	});
});

describe("planRunReconciliation — requires_approval runs", () => {
	const approvalRun = (metadata: Record<string, unknown> | null) =>
		run({
			status: "requires_approval",
			updatedAt: iso(2 * 60 * 60 * 1000),
			metadata,
		});

	it("takes no action while the approval is pending and unexpired", () => {
		expect(
			plan(
				[approvalRun({ approvalRequestId: "appr-1" })],
				[{ id: "appr-1", status: "pending", expiresAt: iso(-60 * 60 * 1000) }],
			),
		).toEqual([]);
	});

	it("marks the run canceled when the pending approval's expiresAt has passed", () => {
		const actions = plan(
			[approvalRun({ approvalRequestId: "appr-1" })],
			[{ id: "appr-1", status: "pending", expiresAt: iso(60 * 1000) }],
		);
		expect(actions).toHaveLength(1);
		expect(actions[0]).toMatchObject({
			kind: "mark_expired",
			expectedStatus: "requires_approval",
			patchStatus: "canceled",
			eventKind: "run.canceled",
			approvalRequestId: "appr-1",
		});
	});

	it("takes no action on resolved (approved/rejected/cancelled) approvals", () => {
		for (const status of ["approved", "rejected", "cancelled"]) {
			expect(
				plan(
					[approvalRun({ approvalRequestId: "appr-1" })],
					[{ id: "appr-1", status, expiresAt: iso(60 * 1000) }],
				),
			).toEqual([]);
		}
	});
});

describe("planRunReconciliation — held Home delegations", () => {
	const HOUR = 60 * 60 * 1000;
	const held = (input: {
		id?: string;
		createdAgoMs?: number;
		reason?: string;
		request?: string;
		target?: string;
		expiresAt?: string;
		childRunId?: string;
	}) =>
		run({
			id: input.id ?? "held-1",
			status: "requires_approval",
			createdAt: iso(input.createdAgoMs ?? HOUR),
			updatedAt: iso(input.createdAgoMs ?? HOUR),
			childRunId: input.childRunId ?? null,
			metadata: {
				approvalRequestId: null,
				homeDelegation: {
					workOrder: {
						kind: "tedi.delegate",
						status: "draft",
						targetTediId: input.target ?? "tedi-cto",
						targetTediLabel: "CTO",
						sourceContent:
							input.request ?? "Refactor the scheduler module in the repo.",
					},
					decision: {
						canAutoDispatch: false,
						mode: "needs_approval",
						reason: input.reason ?? "high risk requires human approval",
					},
					...(input.expiresAt ? { expiresAt: input.expiresAt } : {}),
				},
			},
		});
	const planWithTtl = (runs: LedgerRunRow[], approvalTtlHours?: number) =>
		planRunReconciliation({
			runs,
			approvals: new Map(),
			now: NOW,
			approvalTtlHours,
		});

	it("keeps a held delegation open inside the organization's review window", () => {
		expect(planWithTtl([held({ createdAgoMs: 23 * HOUR })], 24)).toEqual([]);
	});

	it("expires a held delegation once the review window passes, without approving it", () => {
		const actions = planWithTtl([held({ createdAgoMs: 25 * HOUR })], 24);
		expect(actions).toHaveLength(1);
		expect(actions[0]).toMatchObject({
			kind: "mark_expired",
			runId: "held-1",
			expectedStatus: "requires_approval",
			patchStatus: "canceled",
			progressLabel: "Approval expired",
			approvalRequestId: null,
		});
		expect(actions[0]?.reason).toMatch(/^no decision before it expired at /);
		expect(actions[0]?.operatorMessage).toMatch(/Nothing was dispatched/);
	});

	it("leaves dispatched and row-backed approvals to their own paths", () => {
		expect(
			planWithTtl(
				[held({ createdAgoMs: 900 * HOUR, childRunId: "child-1" })],
				24,
			),
		).toEqual([]);
		const rowBacked = held({ createdAgoMs: 900 * HOUR });
		rowBacked.metadata = { ...rowBacked.metadata, approvalRequestId: "appr-1" };
		expect(
			planRunReconciliation({
				runs: [rowBacked],
				approvals: new Map([
					[
						"appr-1",
						{ id: "appr-1", status: "pending", expiresAt: iso(-HOUR) },
					],
				]),
				now: NOW,
				approvalTtlHours: 24,
			}),
		).toEqual([]);
	});
});

describe("planRunReconciliation — batch behavior", () => {
	it("caps actions per sweep and reconciles oldest-first", () => {
		const runs = Array.from(
			{ length: MAX_LEDGER_ACTIONS_PER_SWEEP + 5 },
			(_, index) =>
				run({
					id: `run-${String(index).padStart(2, "0")}`,
					status: "running",
					// run-00 is the YOUNGEST eligible, run-14 the oldest.
					updatedAt: iso(STALL_RUNNING_MS + 1000 + index * 60 * 1000),
				}),
		);
		const actions = plan(runs);
		expect(actions).toHaveLength(MAX_LEDGER_ACTIONS_PER_SWEEP);
		// Oldest (largest msAgo → highest index) first; the 5 youngest are cut.
		expect(actions[0]?.runId).toBe("run-14");
		expect(actions.at(-1)?.runId).toBe("run-05");
		expect(actions.map((action) => action.runId)).not.toContain("run-00");
	});
});

describe("terminalChildOutcomeFromStatus", () => {
	it("propagates only a failed/canceled child outcome to the parent", () => {
		expect(terminalChildOutcomeFromStatus("failed")).toBe("failed");
		expect(terminalChildOutcomeFromStatus("canceled")).toBe("canceled");
	});

	it("leaves a completed or still-live child untouched (parent not terminalized)", () => {
		expect(terminalChildOutcomeFromStatus("completed")).toBe(null);
		expect(terminalChildOutcomeFromStatus("running")).toBe(null);
		expect(terminalChildOutcomeFromStatus("streaming")).toBe(null);
		expect(terminalChildOutcomeFromStatus("queued")).toBe(null);
		expect(terminalChildOutcomeFromStatus(undefined)).toBe(null);
		expect(terminalChildOutcomeFromStatus(null)).toBe(null);
	});
});
