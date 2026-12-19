import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import { createOsOutput } from "../services/workspace-output-revisions";
import type { KernelRequestPolicy } from "@tedix/api-contract/schemas/kernel-request";
import { describe, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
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
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	workspaceOutputFixture(sqlite, { coreSchemaExists: true });
	const prepare = vi.fn((sql: string) => sqlite.prepare(sql));
	const db = createDbClient(
		createD1Facade({ prepare, exec: (sql) => sqlite.exec(sql) }),
	);
	const context = {
		db,
		env: {},
		authType: "user",
		user: { sub: "user-ada" },
	} as BaseContext;
	await db.insert(organizationMembers).values({
		id: "member-one",
		organizationId: "org-example",
		descopeUserId: "user-ada",
		email: "ada@example.com",
		status: "active",
	});
	await db.insert(osWorkspaces).values({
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
	await db.insert(kernelRuntimeRuns).values({
		id: "run-one",
		organizationId: "org-example",
		conversationId: "home-one",
		status: "completed",
		outputMessageId: null,
		metadata: { workItemId: "work-one", preserveConcurrentField: "kept" },
		createdAt: now,
		updatedAt: now,
	});
	await db.insert(workItems).values({
		id: "work-one",
		orgId: "org-example",
		title: "Read the requested revision",
		disposition: "completed",
		admissionSpecRevision: "test",
		createdAt: now,
	});
	// Seed a finished Attempt directly; admission is outside this suite.
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	await db.insert(workAttempts).values({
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
	return { context, db, prepare };
}
describe("Home request source adapter", () => {
	it("waits for the Home output pointer before probing and acknowledges the later reply", async () => {
		const { context, db, prepare } = await fixture(undefined, true);
		const row = (await getHomeKernelRequest(db, "org-example", "run-one"))!;
		const policy = (await readKernelRequestPolicy(context, "org-example"))!;
		prepare.mockClear();
		const waiting = await reconcileHomeKernelRequest(context, row, policy);
		expect(waiting.snapshot.state).toBe("running");
		expect(waiting.nextDueAt).not.toBeNull();
		expect(
			prepare.mock.calls.some(([sql]) =>
				sql.includes('from "organization_members"'),
			),
		).toBe(false);

		await db.update(kernelRuntimeRuns).set({ outputMessageId: "answer-one" });
		await db.insert(kernelRuntimeEvents).values({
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
	it("carries a real durable source through canonical Work, target readback and acknowledged report", async () => {
		const { context, db } = await fixture();
		const row = (await getHomeKernelRequest(db, "org-example", "run-one"))!;
		expect(row.snapshot.state).toBe("received");
		const policy = (await readKernelRequestPolicy(context, "org-example"))!;
		const final = await reconcileHomeKernelRequest(context, row, policy);
		expect(final.snapshot).toMatchObject({
			state: "learned",
			outcome: "verified",
			learning: "no_new_lesson",
			workItemId: "work-one",
			attemptId: "attempt-one",
			delivery: { status: "acknowledged" },
			workOrder: {
				workItemId: "work-one",
				workVersion: 1,
				goal: "Read the requested revision",
				citations: ["work:work-one@1"],
				acceptance: { checks: row.snapshot.checks },
				destination: { kind: "home", sourceId: "run-one" },
			},
		});
		expect(await db.select().from(kernelRuntimeEvents)).toHaveLength(1);
		const report = (await db.select().from(kernelRuntimeEvents))[0]!;
		expect(report.payload?.content).toContain(
			"[Open the Work item](/work/items/work-one)",
		);
		expect(report.payload?.metadata).toMatchObject({
			kernelRequestAcceptance: { observations: final.snapshot.observations },
		});
		await reconcileHomeKernelRequest(context, final, policy);
		expect(await db.select().from(kernelRuntimeEvents)).toHaveLength(1);
		expect(
			(await db.select().from(kernelRuntimeRuns))[0]?.metadata
				?.preserveConcurrentField,
		).toBe("kept");
	});
	it("keeps wrong revisions unverified and records a machine-owned repair on existing Work", async () => {
		const { context, db } = await fixture("revision-other");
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
		expect(await db.select().from(kernelRuntimeEvents)).toHaveLength(0);
		expect(await db.select().from(workItemComments)).toHaveLength(1);
		expect(final.nextOwner).toBe("kernel-example");
		expect(final.nextDueAt).not.toBeNull();
	});
});
