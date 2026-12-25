import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import { createWorkspaceTestCore } from "../../test/workspace-test-core";
import { createOsOutput } from "../services/workspace-output-revisions";
import type { KernelRequestPolicy } from "@tedix/api-contract/schemas/kernel-request";
import { describe, expect, it, onTestFinished, vi } from "vite-plus/test";
import { env as workerEnv } from "../../test/stubs/cloudflare-workers";
import { coreTable } from "@tedix/db/core-store/client";
import { kernelRuntimeRuns } from "@tedix/db/schema/kernel-runtime-runs";
import { kernelRuntimeEvents } from "@tedix/db/schema/runtime-event-ledgers";
import { workAttempts } from "@tedix/db/schema/work-attempts";
import { workItems, workItemComments } from "@tedix/db/schema/work-items";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { osWorkspaces } from "@tedix/db/schema/os-workspaces";
import { getHomeKernelRequest } from "@tedix/db/queries/kernel-requests/home";
import type { BaseContext } from "../rpc/orpc";
import { captureHomeKernelRequest } from "./request-home-capture";
import { reconcileHomeKernelRequest } from "./request-home-reconcile";
import { readKernelRequestPolicy } from "./request-policy";
import * as reconcileBudget from "./request-reconcile-budget";
import { reconcileDueHomeKernelRequests } from "./request-reconcile-due";
const config = vi.hoisted(() => ({
	value: {
		version: 1,
		enabled: true,
		nextOwner: "kernel-example",
		retryMs: 1000,
		probeTimeoutMs: 1000,
		maxProbeAttempts: 3,
		runBudgetMs: 1000,
		repositoryTargets: [],
	} as KernelRequestPolicy,
}));
vi.mock("@tedix/db/queries/kernel-runtime-support", () => ({
	getActivePolicyPackDefinition: async () => ({
		kernelRequestCoordinator: config.value,
	}),
}));
vi.mock("../rpc/routers/kernel/conversation-index-writes", () => ({
	applyKernelConversationEvent: async () => {},
}));
const now = "2026-10-17T10:00:00.000Z";
async function fixture(revisionId = "revision-one", replyOnly = false) {
	const { db, engine, queries, url } =
		await createWorkspaceTestCore("org-example");
	// Output writes check the deletion ledger through the Worker env.
	Object.assign(workerEnv, { CORE_STORE: "postgres", CORE_DATABASE_URL: url });
	onTestFinished(() => {
		delete (workerEnv as Record<string, unknown>).CORE_STORE;
		delete (workerEnv as Record<string, unknown>).CORE_DATABASE_URL;
	});
	workspaceOutputFixture(db);
	const context = {
		db,
		env: {},
		authType: "user",
		user: { sub: "user-ada" },
	} as BaseContext;
	await db.insert(coreTable(db, organizationMembers)).values({
		id: "member-one",
		organizationId: "org-example",
		descopeUserId: "user-ada",
		email: "ada@example.com",
		status: "active",
	});
	await db.insert(coreTable(db, osWorkspaces)).values({
		id: "workspace-one",
		organizationId: "org-example",
		name: "Example workspace",
		visibility: "private",
		ownerUserId: "user-ada",
		createdByKind: "user",
		createdById: "user-ada",
		createdAt: now,
		updatedAt: now,
	});
	await createOsOutput(
		db,
		{
			id: "output-one",
			organizationId: "org-example",
			workspaceId: "workspace-one",
			kind: "document",
			title: "Example document",
			status: "active",
			currentRevisionId: revisionId,
			createdByKind: "user",
			createdById: "user-ada",
			createdAt: now,
			updatedAt: now,
		},
		{
			id: revisionId,
			organizationId: "org-example",
			outputId: "output-one",
			revision: 1,
			content: JSON.stringify({ kind: "document", blocks: [] }),
			createdByKind: "user",
			createdById: "user-ada",
			createdAt: now,
		},
	);
	await captureHomeKernelRequest(context, {
		organizationId: "org-example",
		runId: "run-one",
		conversationId: "home-one",
		checks: replyOnly
			? [{ kind: "home_response" }]
			: [
					{
						kind: "os_output_revision",
						outputId: "output-one",
						revisionId: "revision-one",
					},
				],
	});
	const runs = coreTable(db, kernelRuntimeRuns);
	const events = coreTable(db, kernelRuntimeEvents);
	await db.insert(runs).values({
		id: "run-one",
		organizationId: "org-example",
		conversationId: "home-one",
		status: "completed",
		outputMessageId: null,
		metadata: { workItemId: "work-one", preserveConcurrentField: "kept" },
		createdAt: now,
		updatedAt: now,
	});
	await db.insert(coreTable(db, workItems)).values({
		id: "work-one",
		orgId: "org-example",
		title: "Read the requested revision",
		disposition: "completed",
		admissionSpecRevision: "test",
		createdAt: now,
	});
	// Seed a finished Attempt directly; admission is outside this suite.
	await engine.exec(
		"ALTER TABLE work_attempts DISABLE TRIGGER work_attempt_admission_insert_guard",
	);
	await db.insert(coreTable(db, workAttempts)).values({
		id: "attempt-one",
		orgId: "org-example",
		workItemId: "work-one",
		executorType: "tedi",
		executorId: "tedi-example",
		attemptNumber: 1,
		runtimeState: "finished",
		outcome: "succeeded",
		startedAt: now,
		heartbeatAt: now,
		finishedAt: now,
	});
	await engine.exec(
		"ALTER TABLE work_attempts ENABLE TRIGGER work_attempt_admission_insert_guard",
	);
	return { context, db, queries, runs, events };
}
describe("Home request source adapter", () => {
	it("waits for the Home output pointer before probing and acknowledges the later reply", async () => {
		const { context, db, queries, runs, events } = await fixture(
			undefined,
			true,
		);
		const row = (await getHomeKernelRequest(db, "org-example", "run-one"))!;
		const policy = (await readKernelRequestPolicy(context, "org-example"))!;
		queries.length = 0;
		const waiting = await reconcileHomeKernelRequest(context, row, policy);
		expect(waiting.snapshot.state).toBe("running");
		expect(waiting.nextDueAt).not.toBeNull();
		expect(
			queries.some((sql) => sql.includes('from "organization_members"')),
		).toBe(false);

		await db.update(runs).set({ outputMessageId: "answer-one" });
		await db.insert(events).values({
			id: "reply-one",
			organizationId: "org-example",
			conversationId: "home-one",
			runId: "run-one",
			messageId: "answer-one",
			kind: "message.completed",
			payload: { role: "assistant", content: "Here is the draft." },
			runtimeBackend: "custom",
			createdAt: now,
		});
		const final = await reconcileHomeKernelRequest(context, waiting, policy);
		expect(final.snapshot).toMatchObject({
			state: "learned",
			delivery: { status: "acknowledged", receiptRef: "reply-one" },
		});
	});
	it.each([
		{ failure: "missing pointer", outputMessageId: null },
		{ failure: "missing reply", outputMessageId: "answer-one" },
		{ failure: "lookup deadline", outputMessageId: "answer-one" },
	])(
		"stops scheduling after the grace period and reader limit: $failure",
		async ({ failure, outputMessageId }) => {
			vi.useFakeTimers({ toFake: ["Date"] });
			const read = vi.spyOn(reconcileBudget, "kernelReconcileRead");
			if (failure === "lookup deadline")
				read.mockRejectedValue(
					new reconcileBudget.KernelReconcileDeferred(
						"Reconcile read deferred",
					),
				);
			try {
				vi.setSystemTime(now);
				const { context, db, runs } = await fixture(undefined, true);
				const orgId = "org-example";
				const readRequest = async () =>
					(await getHomeKernelRequest(db, orgId, "run-one"))!;
				const row = await readRequest();
				await reconcileHomeKernelRequest(
					context,
					row,
					(await readKernelRequestPolicy(context, orgId))!,
				);
				await db.update(runs).set({ outputMessageId });

				vi.setSystemTime(Date.parse(now) + 14 * 60_000);
				await reconcileDueHomeKernelRequests(context, orgId);
				const waiting = await readRequest();
				expect(waiting.snapshot.state).toBe("running");
				expect(waiting.snapshot.readerRecoveryAttempts).toBe(0);

				vi.setSystemTime(Date.parse(now) + 15 * 60_000);
				for (let count = 1; count <= 3; count++) {
					await reconcileDueHomeKernelRequests(context, orgId);
					expect((await readRequest()).snapshot.readerRecoveryAttempts).toBe(
						count,
					);
					vi.setSystemTime(Date.now() + config.value.retryMs);
				}
				const closed = await readRequest();
				expect(closed).toMatchObject({
					nextDueAt: null,
					nextAction: "reader_recovery_exhausted",
					snapshot: { state: "cancelled" },
				});
				expect(await reconcileDueHomeKernelRequests(context, orgId)).toBe(0);
				expect((await readRequest()).version).toBe(closed.version);
				expect(await db.select().from(coreTable(db, workItemComments))).toEqual(
					[],
				);
			} finally {
				read.mockRestore();
				vi.useRealTimers();
			}
		},
	);
	it("carries a real durable source through canonical Work, target readback and acknowledged report", async () => {
		const { context, db, runs, events } = await fixture();
		const row = (await getHomeKernelRequest(db, "org-example", "run-one"))!;
		const policy = (await readKernelRequestPolicy(context, "org-example"))!;
		const final = await reconcileHomeKernelRequest(context, row, policy);
		expect(final.snapshot).toMatchObject({
			state: "learned",
			outcome: "verified",
			workItemId: "work-one",
			attemptId: "attempt-one",
			delivery: { status: "acknowledged" },
			workOrder: {
				workItemId: "work-one",
				acceptance: { checks: row.snapshot.checks },
				destination: { kind: "home", sourceId: "run-one" },
			},
		});
		const report = (await db.select().from(events))[0]!;
		expect(final.snapshot.delivery?.receiptRef).toBe(report.id);
		expect(report.payload?.content).toContain("/work/items/work-one");
		expect(report.payload?.metadata).toMatchObject({
			kernelRequestAcceptance: { observations: final.snapshot.observations },
		});
		await reconcileHomeKernelRequest(context, final, policy);
		expect(await db.select().from(events)).toHaveLength(1);
		expect(
			(await db.select().from(runs))[0]?.metadata?.preserveConcurrentField,
		).toBe("kept");
	});
	it("keeps wrong revisions unverified and records a machine-owned repair on existing Work", async () => {
		const { context, db, events } = await fixture("revision-other");
		const row = (await getHomeKernelRequest(db, "org-example", "run-one"))!;
		const final = await reconcileHomeKernelRequest(
			context,
			row,
			(await readKernelRequestPolicy(context, "org-example"))!,
		);
		expect(final.snapshot).toMatchObject({
			state: "verifying",
			outcome: "failed",
		});
		expect(await db.select().from(events)).toHaveLength(0);
		expect(
			await db.select().from(coreTable(db, workItemComments)),
		).toHaveLength(1);
		expect(final.nextOwner).toBe("kernel-example");
		expect(final.nextDueAt).not.toBeNull();
	});
});
