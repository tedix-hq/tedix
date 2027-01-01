import { describe, expect, it, onTestFinished } from "vite-plus/test";
import type { DbClient } from "../client";
import { createMigratedPostgres } from "../test/test-postgres";
import { getKernelConversation } from "./kernel-conversations/reads";
import { kernelConversationRowId } from "./kernel-conversations/row-id";
import { KernelRuntimeEventConflictError } from "./kernel-runtime-events/writes";
import { listKernelRuntimeEvents } from "./kernel-runtime-events/reads";
import { getKernelRuntimeRun } from "./kernel-run-reads";
import { openKernelRuntimeTurn } from "./kernel-run-turns";
import { admitSubmission } from "./runtime-submissions/admission";
import { startAttempt } from "./runtime-submissions/attempts";
import { getSubmissionById } from "./runtime-submissions/read-models";
import { kernelConversations } from "../schema-pg/tables/kernel";
import { runtimeSubmissionAttempts } from "../schema-pg/tables/tedis";

const CREATED_AT = "2026-10-11T10:00:00.000Z";

async function setup() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations(id,name,slug) VALUES ('org-1','Org One','org-1'), ('org-2','Org Two','org-2')
	`);
	return db;
}

function turnParams(options?: {
	causeEventId?: string;
	replay?: boolean;
	attemptId?: string;
}) {
	return {
		run: {
			id: "run-1",
			organizationId: "org-1",
			conversationId: "home:topic",
			status: "running" as const,
			createdAt: CREATED_AT,
			updatedAt: CREATED_AT,
		},
		events: [
			{
				id: "evt-received",
				organizationId: "org-1",
				kind: "message.received" as const,
				conversationId: "home:topic",
				runId: "run-1",
				messageId: "run-1:input",
				payload: { role: "user", content: "hello" },
				createdAt: CREATED_AT,
			},
			{
				id: "evt-started",
				organizationId: "org-1",
				kind: "run.started" as const,
				conversationId: "home:topic",
				runId: "run-1",
				messageId: "run-1:input",
				causeEventId: options?.causeEventId ?? "evt-received",
				payload: { status: "running" },
				createdAt: CREATED_AT,
			},
		] as const,
		conversation: options?.replay
			? null
			: {
					organizationId: "org-1",
					conversationId: "home:topic",
					channel: "home",
					createdAt: CREATED_AT,
				},
		submission: options?.attemptId
			? {
					attempt: {
						submissionId: "sub:run-1",
						organizationId: "org-1",
						attemptId: options.attemptId,
					},
					admittedEvent: {
						id: "evt-submission-admitted",
						organizationId: "org-1",
						kind: "submission.admitted" as const,
						conversationId: "home:topic",
						runId: "run-1",
						payload: { submissionId: "sub:run-1" },
						createdAt: CREATED_AT,
					},
				}
			: null,
	};
}

function admitRunSubmission(db: DbClient) {
	return admitSubmission(db, {
		id: "sub:run-1",
		organizationId: "org-1",
		subjectKind: "kernel",
		subjectId: "kernel:org-1",
		sourceKind: "home",
		conversationId: "home:topic",
		runId: "run-1",
	});
}

describe("openKernelRuntimeTurn", () => {
	it("persists the turn and replays it without duplicating events or counting the message twice", async () => {
		const db = await setup();
		await db.insert(kernelConversations).values({
			id: kernelConversationRowId("org-1", "home:topic"),
			organizationId: "org-1",
			conversationId: "home:topic",
			lastMessageAt: CREATED_AT,
			messageCount: 0,
		});
		const result = await openKernelRuntimeTurn(db, turnParams());
		expect(result.events.map((event) => event.inserted)).toEqual([true, true]);
		expect(
			(await getKernelRuntimeRun(db, { id: "run-1", organizationId: "org-1" }))
				?.status,
		).toBe("running");
		const conversationScope = {
			organizationId: "org-1",
			conversationId: "home:topic",
		};
		expect(await getKernelConversation(db, conversationScope)).toMatchObject({
			messageCount: 1,
		});

		const replay = await openKernelRuntimeTurn(
			db,
			turnParams({ replay: true }),
		);
		expect(replay.events.map((event) => event.inserted)).toEqual([
			false,
			false,
		]);
		expect(replay.events[1]?.row.causeEventId).toBe("evt-received");
		const rows = await listKernelRuntimeEvents(db, {
			organizationId: "org-1",
			runId: "run-1",
			order: "asc",
		});
		expect(rows.map((row) => [row.kind, row.causeEventId])).toEqual([
			["message.received", null],
			["run.started", "evt-received"],
		]);
		expect(
			(await getKernelConversation(db, conversationScope))?.messageCount,
		).toBe(1);
		expect(
			await getKernelConversation(db, {
				...conversationScope,
				organizationId: "org-2",
			}),
		).toBeUndefined();
	});

	it("rejects a run.started whose cause row does not exist", async () => {
		const db = await setup();
		await expect(
			openKernelRuntimeTurn(db, turnParams({ causeEventId: "evt-missing" })),
		).rejects.toBeInstanceOf(KernelRuntimeEventConflictError);
	});

	it("opens the first submission attempt and its receipt in the same batch", async () => {
		const db = await setup();
		await admitRunSubmission(db);
		await openKernelRuntimeTurn(db, turnParams({ attemptId: "attempt-1" }));
		const submission = await getSubmissionById(db, "sub:run-1", "org-1");
		expect(submission).toMatchObject({
			status: "running",
			attemptCount: 1,
			currentAttemptId: "attempt-1",
		});
		const kinds = (
			await listKernelRuntimeEvents(db, {
				organizationId: "org-1",
				runId: "run-1",
			})
		).map((row) => row.kind);
		expect(kinds).toContain("submission.admitted");
	});

	it("leaves a submission another start already attempted untouched", async () => {
		const db = await setup();
		await admitRunSubmission(db);
		const winner = await startAttempt(db, {
			submissionId: "sub:run-1",
			organizationId: "org-1",
		});
		await openKernelRuntimeTurn(db, turnParams({ attemptId: "attempt-late" }));
		const submission = await getSubmissionById(db, "sub:run-1", "org-1");
		expect(submission).toMatchObject({
			status: "running",
			attemptCount: 1,
			currentAttemptId: winner.attempt?.id,
		});
		const attempts = await db.select().from(runtimeSubmissionAttempts);
		expect(attempts.map((attempt) => attempt.id)).toEqual([winner.attempt?.id]);
	});
});
