import { describe, expect, it, onTestFinished } from "vite-plus/test";
import { eq } from "drizzle-orm";
import { createMigratedPostgres } from "../test/test-postgres";
import { kernelRequests } from "../schema/kernel-requests";
import { kernelRuntimeEvents } from "../schema/runtime-event-ledgers";
import { kernelConversationGrants } from "../schema/kernel-conversations";
import { workAttempts } from "../schema/work-attempts";
import { workItems } from "../schema/work-items";
import { organizationMembers } from "../schema/organization-members";
import { publishKernelRequestReport } from "./kernel-requests/home";
import { receiveKernelRequest } from "./kernel-requests/requests";
const now = "2026-10-17T10:00:00.000Z";
const scope = {
	id: "request-one",
	organizationId: "org-example",
	ownerUserId: "user-ada",
};
const snapshot = {
	state: "verifying" as const,
	workItemId: "work-one",
	attemptId: "attempt-one",
	briefRevision: 1,
	checks: [],
	acceptanceKey: "acceptance-one",
	observations: [],
	outcome: "verified" as const,
	delivery: {
		intentId: "intent-one",
		status: "pending" as const,
		receiptRef: null,
	},
	learning: null,
};
async function fixture() {
	const { db, engine, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(`
		INSERT INTO organizations (id,name,slug) VALUES
			('org-example','Example','example'), ('org-other','Other','other');
		INSERT INTO tedis (id,organization_id,name,slug,status)
			VALUES ('tedi-example','org-example','Worker','worker','active');
	`);
	await db.insert(organizationMembers).values({
		id: "member-one",
		organizationId: scope.organizationId,
		descopeUserId: scope.ownerUserId,
		email: "ada@example.com",
		status: "active",
	});
	await db.insert(workItems).values({
		id: "work-one",
		orgId: scope.organizationId,
		title: "Example target",
		disposition: "accepted",
		admissionSpecRevision: "test",
		createdAt: now,
	});
	const startAttempt = async (id: string, attemptNumber: number) => {
		const admissionId = `admission-${id}`;
		const expiresAt = "2026-10-17T11:00:00.000Z";
		await engine.query(
			`INSERT INTO work_admissions
				(id,org_id,work_item_id,work_item_version,admission_spec_revision,executor_type,executor_id,decision,decided_at,expires_at,created_at)
			VALUES ($1,$2,'work-one',1,'test','tedi','tedi-example','admitted',$3,$4,$3)`,
			[admissionId, scope.organizationId, now, expiresAt],
		);
		await db.insert(workAttempts).values({
			id,
			admissionId,
			orgId: scope.organizationId,
			workItemId: "work-one",
			executorType: "tedi",
			executorId: "tedi-example",
			attemptNumber,
			startedAt: now,
			heartbeatAt: now,
			expiresAt,
		});
	};
	await startAttempt("attempt-one", 1);
	await db
		.update(workAttempts)
		.set({
			runtimeState: "finished",
			outcome: "succeeded",
			finishedAt: now,
			version: 2,
		})
		.where(eq(workAttempts.id, "attempt-one"));
	const completeWork = () =>
		db
			.update(workItems)
			.set({ disposition: "completed" })
			.where(eq(workItems.id, "work-one"));
	await completeWork();
	await receiveKernelRequest(db, {
		...scope,
		sourceKind: "home",
		sourceId: "run-one",
		conversationId: "home-one",
		snapshot,
		nextOwner: "kernel",
		nextAction: "deliver_report",
		nextDueAt: now,
		lastEventId: "request-event",
		createdAt: now,
		updatedAt: now,
	});
	const input = {
		...scope,
		expectedVersion: 1,
		acceptanceKey: "acceptance-one",
		attemptId: "attempt-one",
		workItemId: "work-one",
		intentId: "intent-one",
		conversationId: "home-one",
		runId: "run-one",
		messageId: "message-one",
		payload: {
			role: "assistant",
			content: "Verified",
			metadata: { requestId: scope.id },
		},
		now,
	};
	return { db, input, startAttempt, completeWork };
}
describe("atomic request report publication", () => {
	it("publishes once and returns the same source acknowledgment on replay", async () => {
		const { db, input } = await fixture();
		expect(
			await publishKernelRequestReport(db, {
				...input,
				organizationId: "org-other",
			}),
		).toBeUndefined();
		expect(await db.select().from(kernelRuntimeEvents)).toHaveLength(0);
		expect((await publishKernelRequestReport(db, input))?.id).toBe(
			"intent-one",
		);
		expect((await publishKernelRequestReport(db, input))?.id).toBe(
			"intent-one",
		);
		expect(await db.select().from(kernelRuntimeEvents)).toMatchObject([
			{ organizationId: scope.organizationId, payload: input.payload },
		]);
	});
	it("refuses a newly admitted successor even before the request binding catches up", async () => {
		const { db, input, startAttempt, completeWork } = await fixture();
		await db
			.update(workItems)
			.set({ disposition: "accepted" })
			.where(eq(workItems.id, "work-one"));
		await startAttempt("attempt-two", 2);
		await completeWork();
		expect(await publishKernelRequestReport(db, input)).toBeUndefined();
		expect(await db.select().from(kernelRuntimeEvents)).toHaveLength(0);
	});
	it("refuses cancellation, revoked source membership, conversation ACL changes and stale CAS", async () => {
		for (const fault of [
			"cancel",
			"membership",
			"conversation",
			"version",
		] as const) {
			const { db, input } = await fixture();
			if (fault === "cancel")
				await db
					.update(workItems)
					.set({ disposition: "cancelled" })
					.where(eq(workItems.id, "work-one"));
			if (fault === "membership")
				await db
					.update(organizationMembers)
					.set({ status: "deactivated" })
					.where(eq(organizationMembers.id, "member-one"));
			if (fault === "conversation")
				await db.insert(kernelConversationGrants).values({
					id: "grant-one",
					organizationId: scope.organizationId,
					conversationId: "home-one",
					granteeDescopeUserId: "user-other",
					access: "owner",
				});
			if (fault === "version")
				await db
					.update(kernelRequests)
					.set({ version: 2 })
					.where(eq(kernelRequests.id, scope.id));
			expect(await publishKernelRequestReport(db, input)).toBeUndefined();
			expect(await db.select().from(kernelRuntimeEvents)).toHaveLength(0);
		}
	});
});
