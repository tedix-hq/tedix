import { admitKernelAutoWrite } from "./approvals/kernel-auto-write";
import { tediApprovalRequests } from "../schema/approvals";
import { tediApprovalExecutionReceipts } from "../schema/approval-simulations";
import { auditEvents } from "../schema/audit-events";
import { describe, expect, it } from "vite-plus/test";
import { createDbClient } from "../client";
import { kernelRuntimeRuns } from "../schema/kernel-runtime-runs";
import { createD1Facade } from "../test/d1-facade";
import { createMigratedSqlite } from "../test/migrated-sqlite";
import { listKernelRuntimeEvents } from "./kernel-runtime-events/reads";
import { getKernelRuntimeRun } from "./kernel-run-reads";
import {
	type SettleKernelRuntimeTurnParams,
	settleKernelRuntimeTurn,
} from "./kernel-run-turns";

const RUN_UPDATED_AT = "2026-10-09T10:00:04.000Z";
const SETTLED_AT = "2026-10-09T10:00:05.000Z";
const RUN = { id: "run-1", organizationId: "org-1" };
const TRANSCRIPT = { organizationId: RUN.organizationId, runId: RUN.id };
const CONVERSATION_ID = "home:main";
const EVENT_IDS = ["evt-message", "evt-terminal"];

async function setup(
	status: typeof kernelRuntimeRuns.$inferInsert.status = "running",
) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	const db = createDbClient(createD1Facade(sqlite));
	await db.insert(kernelRuntimeRuns).values({
		...RUN,
		conversationId: CONVERSATION_ID,
		status,
		createdAt: "2026-10-09T10:00:00.000Z",
		updatedAt: RUN_UPDATED_AT,
	});
	return {
		sqlite,
		db,
		readRun: () => getKernelRuntimeRun(db, RUN),
		readTranscript: () =>
			listKernelRuntimeEvents(db, { ...TRANSCRIPT, order: "asc" }),
	};
}

function turnParams(
	fromStatus: "running" | "requires_approval" = "running",
	status: "completed" | "failed" = "completed",
): SettleKernelRuntimeTurnParams {
	return {
		run: {
			...RUN,
			fromStatus,
			patch: { status, updatedAt: SETTLED_AT },
		},
		events: [
			{
				id: "evt-message",
				...TRANSCRIPT,
				kind: "message.completed",
				conversationId: CONVERSATION_ID,
				payload: { role: "assistant", content: "Done." },
				createdAt: SETTLED_AT,
			},
			{
				id: "evt-terminal",
				...TRANSCRIPT,
				kind: `run.${status}`,
				conversationId: CONVERSATION_ID,
				payload: { status },
				createdAt: "2026-10-09T10:00:05.001Z",
			},
		],
	};
}

describe("settleKernelRuntimeTurn", () => {
	it("settles the run and returns the original transcript on replay", async () => {
		const { db, readRun, readTranscript } = await setup();
		const input = turnParams();
		const first = await settleKernelRuntimeTurn(db, input);
		expect(first.runTransitioned).toBe(true);
		expect(first.events.map((event) => event.inserted)).toEqual([true, true]);
		expect(first.events.map((event) => event.row.id)).toEqual(EVENT_IDS);

		const replay = await settleKernelRuntimeTurn(db, input);
		expect(replay.runTransitioned).toBe(false);
		expect(replay.events).toEqual(
			first.events.map(({ row }) => ({ row, inserted: false })),
		);
		expect((await readRun())?.status).toBe("completed");
		expect((await readTranscript()).map((row) => row.id)).toEqual(EVENT_IDS);
	});

	it("rolls back the blocked run and assistant message when the terminal event fails", async () => {
		const { sqlite, db, readRun, readTranscript } =
			await setup("requires_approval");
		sqlite.exec(
			"CREATE TRIGGER reject_event BEFORE INSERT ON kernel_runtime_events WHEN NEW.kind = 'run.failed' BEGIN SELECT RAISE(ABORT, 'event unavailable'); END",
		);
		const input = turnParams("requires_approval", "failed");
		await expect(
			settleKernelRuntimeTurn(db, {
				...input,
				run: { ...input.run, expectedUpdatedAt: RUN_UPDATED_AT },
			}),
		).rejects.toThrow("event unavailable");
		expect(await readRun()).toMatchObject({
			status: "requires_approval",
			updatedAt: RUN_UPDATED_AT,
		});
		expect(await readTranscript()).toEqual([]);
	});

	it("keeps the transcript when an operator cancel already won the run row", async () => {
		const { db, readRun, readTranscript } = await setup("canceled");
		const result = await settleKernelRuntimeTurn(db, turnParams());
		expect(result.runTransitioned).toBe(false);
		expect((await readRun())?.status).toBe("canceled");
		expect((await readTranscript()).map((row) => row.id)).toEqual(EVENT_IDS);
	});
});

describe("direct policy write durability", () => {
	async function setupAuto(status?: Parameters<typeof setup>[0]) {
		const fixture = await setup(status);
		const approval = {
			id: "approval-1",
			tediId: "tedi-1",
			orgId: RUN.organizationId,
			actionType: "home.tool_write",
			description: "Create a document",
			payload: {},
			createdAt: SETTLED_AT,
			expiresAt: "2026-10-10T10:00:05.000Z",
		};
		const audit = {
			organizationId: RUN.organizationId,
			actorId: "policy",
			actorType: "service" as const,
			resourceType: "approval_request",
			resourceId: approval.id,
		};
		const admission = {
			approval,
			requestedAudit: { ...audit, action: "approval.requested" },
			approvedAudit: { ...audit, action: "approval.approved" },
			runId: RUN.id,
			metadata: { kernelWriteExecutedAt: SETTLED_AT },
			resolvedAt: SETTLED_AT,
			resolution: "Policy trusted",
		};
		const receipt = {
			id: "receipt-1",
			organizationId: RUN.organizationId,
			approvalRequestId: approval.id,
			idempotencyKey: "home-tool-write:approval-1",
			recordHash: "sha256:receipt",
			canonicalInputHash: "sha256:input",
			baselineFenceOutcome: "not_checked" as const,
			outcome: "succeeded" as const,
			observedResult: { outputId: "output-1" },
			providerReceiptRefs: [],
			executedAt: SETTLED_AT,
			createdAt: SETTLED_AT,
		};
		return { ...fixture, admission, receipt };
	}
	it("admits a direct write once without parking and settles it with an execution receipt", async () => {
		const { db, admission, receipt, readRun } = await setupAuto();
		expect(await admitKernelAutoWrite(db, admission)).toBe(true);
		expect(await readRun()).toMatchObject({
			status: "running",
			metadata: { kernelWriteExecutedAt: SETTLED_AT },
		});
		expect((await db.select().from(tediApprovalRequests))[0]).toMatchObject({
			status: "approved",
			resolvedBy: "policy",
		});
		await expect(admitKernelAutoWrite(db, admission)).rejects.toThrow();
		expect(await db.select().from(auditEvents)).toHaveLength(2);
		const result = await settleKernelRuntimeTurn(db, {
			...turnParams(),
			approvalReceipt: receipt,
		});
		expect(result.runTransitioned).toBe(true);
		expect(result.events.map((event) => event.row.id)).toEqual(EVENT_IDS);
		expect(await db.select().from(tediApprovalExecutionReceipts)).toHaveLength(
			1,
		);
	});
	it("an audit failure rolls back approval and execution marker", async () => {
		const { sqlite, db, admission, readRun } = await setupAuto();
		sqlite.exec(
			"CREATE TRIGGER fail_audit BEFORE INSERT ON audit_events WHEN NEW.action = 'approval.approved' BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END",
		);
		await expect(admitKernelAutoWrite(db, admission)).rejects.toThrow();
		expect(await db.select().from(tediApprovalRequests)).toHaveLength(0);
		expect(await db.select().from(auditEvents)).toHaveLength(0);
		expect(await readRun()).toMatchObject({
			status: "running",
			metadata: null,
		});
	});
	it.each(["canceled", "completed"] as const)(
		"does not admit a %s run",
		async (status) => {
			const { db, admission, readRun } = await setupAuto(status);
			expect(await admitKernelAutoWrite(db, admission)).toBe(false);
			expect(await readRun()).toMatchObject({ status, metadata: null });
		},
	);
	it("cannot admit a run owned by another organization", async () => {
		const { db, admission, readRun } = await setupAuto();
		expect(
			await admitKernelAutoWrite(db, {
				...admission,
				approval: { ...admission.approval, orgId: "org-2" },
			}),
		).toBe(false);
		expect(await readRun()).toMatchObject({
			status: "running",
			metadata: null,
		});
	});
	it("never admits an expired approval", async () => {
		const { db, admission } = await setupAuto();
		await expect(
			admitKernelAutoWrite(db, {
				...admission,
				resolvedAt: admission.approval.expiresAt,
			}),
		).rejects.toThrow("expired");
		expect(await db.select().from(tediApprovalRequests)).toHaveLength(0);
	});
	it("a receipt for another organization's approval rolls back settlement", async () => {
		const { db, admission, receipt, readRun, readTranscript } =
			await setupAuto();
		await admitKernelAutoWrite(db, admission);
		await expect(
			settleKernelRuntimeTurn(db, {
				...turnParams(),
				approvalReceipt: { ...receipt, organizationId: "org-2" },
			}),
		).rejects.toThrow();
		expect((await readRun())?.status).toBe("running");
		expect(await readTranscript()).toEqual([]);
	});
});
