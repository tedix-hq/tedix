import { describe, expect, it } from "vite-plus/test";
import {
	KERNEL_RECONCILIATION_METADATA_KEY,
	type LedgerRunRow,
	planRunReconciliation,
	terminalChildOutcomeFromStatus,
} from "./progress-ledger";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.parse("2026-06-11T12:00:00.000Z");

function iso(msAgo: number): string {
	return new Date(NOW - msAgo).toISOString();
}

function run(id: string, overrides: Partial<LedgerRunRow> = {}): LedgerRunRow {
	return {
		id,
		conversationId: "home:main",
		status: "running",
		createdAt: iso(HOUR),
		updatedAt: iso(0),
		childRunId: null,
		delegatedTediId: null,
		metadata: null,
		...overrides,
	};
}

function plan(
	runs: LedgerRunRow[],
	options: Partial<
		Omit<Parameters<typeof planRunReconciliation>[0], "runs">
	> = {},
) {
	return planRunReconciliation({
		runs,
		approvals: new Map(),
		now: NOW,
		...options,
	});
}

describe("planRunReconciliation", () => {
	it("fails only running and queued runs that reach their respective stall limits", () => {
		const actions = plan([
			run("running-stalled", { updatedAt: "2026-06-11 11:45:00" }),
			run("running-fresh", { updatedAt: iso(15 * MINUTE - 1) }),
			run("queued-stalled", { status: "queued", updatedAt: iso(30 * MINUTE) }),
			run("queued-fresh", {
				status: "queued",
				updatedAt: iso(30 * MINUTE - 1),
			}),
		]);

		expect(actions).toMatchObject([
			{
				runId: "queued-stalled",
				expectedStatus: "queued",
				patchStatus: "failed",
			},
			{
				runId: "running-stalled",
				expectedStatus: "running",
				patchStatus: "failed",
			},
		]);
	});

	it("leaves delegated, already reconciled and undated runs alone", () => {
		const stalled = { updatedAt: iso(HOUR) };
		const queued = { ...stalled, status: "queued" };
		expect(
			plan([
				run("with-child", { ...stalled, childRunId: "child-1" }),
				run("reconciled", {
					...stalled,
					metadata: {
						[KERNEL_RECONCILIATION_METADATA_KEY]: { action: "mark_stalled" },
					},
				}),
				run("invalid-date", { updatedAt: "garbage" }),
				run("missing-date", { updatedAt: null }),
				run("work-order", {
					...queued,
					metadata: { delegationWorkOrder: { goal: "x" } },
				}),
				run("home-plan", { ...queued, metadata: { homePlan: { steps: [] } } }),
				run("delegated-tedi", {
					...queued,
					metadata: { delegatedTediId: "tedi-1" },
				}),
			]),
		).toEqual([]);
	});

	it("cancels only the run whose pending approval has expired", () => {
		const approvals = [
			{ id: "waiting", status: "pending", expiresAt: iso(-HOUR) },
			{ id: "elapsed", status: "pending", expiresAt: iso(MINUTE) },
			{ id: "resolved", status: "approved", expiresAt: iso(MINUTE) },
		];
		const runs = approvals.map(({ id }) =>
			run(`run-${id}`, {
				status: "requires_approval",
				metadata: { approvalRequestId: id },
			}),
		);

		expect(
			plan(runs, { approvals: new Map(approvals.map((row) => [row.id, row])) }),
		).toMatchObject([
			{
				runId: "run-elapsed",
				expectedStatus: "requires_approval",
				patchStatus: "canceled",
				approvalRequestId: "elapsed",
			},
		]);
	});

	it("expires a held Home delegation only after its review window lapses", () => {
		const held = run("held", {
			status: "requires_approval",
			createdAt: iso(23 * HOUR),
			metadata: {
				homeDelegation: {
					workOrder: {
						targetTediId: "tedi-cto",
						sourceContent: "Refactor the scheduler.",
					},
					decision: { mode: "needs_approval" },
				},
			},
		});
		const approvalTtlHours = 24;
		expect(plan([held], { approvalTtlHours })).toEqual([]);

		const pending = {
			id: "approval-1",
			status: "pending",
			expiresAt: iso(-3 * HOUR),
		};
		const runs = [
			held,
			{ ...held, id: "dispatched", childRunId: "child-1" },
			{
				...held,
				id: "row-backed",
				metadata: { ...held.metadata, approvalRequestId: pending.id },
			},
		];
		expect(
			plan(runs, {
				approvalTtlHours,
				now: NOW + 2 * HOUR,
				approvals: new Map([[pending.id, pending]]),
			}),
		).toMatchObject([
			{ runId: "held", patchStatus: "canceled", approvalRequestId: null },
		]);
	});

	it("reconciles at most ten runs per sweep, oldest first", () => {
		const runs = Array.from({ length: 11 }, (_, age) =>
			run(String(age), { updatedAt: iso(HOUR + age * MINUTE) }),
		);
		expect(plan(runs).map(({ runId }) => runId)).toEqual([
			"10",
			"9",
			"8",
			"7",
			"6",
			"5",
			"4",
			"3",
			"2",
			"1",
		]);
	});
});

it("propagates child failure and cancellation while leaving other parents open", () => {
	expect(
		["failed", "canceled", "completed", "running", undefined].map(
			terminalChildOutcomeFromStatus,
		),
	).toEqual(["failed", "canceled", null, null, null]);
});
