import { workspaceOutputFixture } from "../../test/workspace-output-fixture";
import { createOsOutput } from "../services/os-workspace-outputs";
import { DatabaseSync } from "node:sqlite";
import type { KernelRequestPolicy } from "@tedix/api-contract/schemas/kernel-request";
import { describe, expect, it, vi } from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import * as runQueries from "@tedix/db/queries/kernel-runtime-runs";
import * as workQueries from "@tedix/db/queries/work-items/crud";
import * as requestQueries from "@tedix/db/queries/kernel-requests";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { schemaDdl } from "@tedix/db/test/schema-ddl";
import {
	kernelRequests,
	kernelRequestEvents,
} from "@tedix/db/schema/kernel-requests";
import {
	kernelRuntimeRuns,
	kernelRuntimeEvents,
	kernelConversationGrants,
} from "@tedix/db/schema/cognitive-runtime";
import {
	workItems,
	workAttempts,
	workItemComments,
} from "@tedix/db/schema/work-items";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { osWorkspaces } from "@tedix/db/schema/os-workspaces";
import {
	getHomeKernelRequest,
	transitionKernelRequest,
	listDueKernelRequestOrganizations,
} from "@tedix/db/queries/kernel-requests";
import type { BaseContext } from "../rpc/orpc";
import { applyKernelRequestEvent } from "./request-driver";
import type { KernelRequestEvent } from "./request-coordinator";
import {
	captureHomeKernelRequest,
	readKernelRequestPolicy,
	reconcileHomeKernelRequest,
	reconcileDueHomeKernelRequests,
} from "./request-home-source";
const localRecovery = vi.hoisted(() => ({ reconcile: vi.fn() }));
vi.mock("./request-local-source", () => ({
	reconcileLocalKernelRequest: localRecovery.reconcile,
}));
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
vi.mock("../rpc/routers/kernel/conversation-index", () => ({
	applyKernelConversationEvent: async () => {},
}));
const now = "2026-10-17T10:00:00.000Z";
async function fixture(revisionId = "revision-one", responseOnly = false) {
	const sqlite = new DatabaseSync(":memory:");
	sqlite.exec("PRAGMA foreign_keys=OFF");
	sqlite.exec(
		schemaDdl(
			kernelRequests,
			kernelRequestEvents,
			kernelRuntimeRuns,
			kernelRuntimeEvents,
			kernelConversationGrants,
			workItems,
			workAttempts,
			workItemComments,
			organizationMembers,
			osWorkspaces,
		),
	);
	workspaceOutputFixture(sqlite);
	const db = createDbClient(createD1Facade(sqlite));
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
		checks: responseOnly
			? []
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
		outputMessageId: responseOnly ? "answer-one" : null,
		metadata: { workItemId: "work-one", preserveConcurrentField: "kept" },
		createdAt: now,
		updatedAt: now,
	});
	await db.insert(workItems).values({
		id: "work-one",
		orgId: "org-example",
		title: "Read the requested revision",
		disposition: "completed",
		createdAt: now,
	});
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
	return { context, db };
}
describe("Home request source adapter", () => {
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
		expect(
			String(report.payload?.content).split(/\s+/).length,
		).toBeLessThanOrEqual(150);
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
	it("skips unchanged projections but repairs missing Home acceptance metadata", async () => {
		const { context, db } = await fixture("revision-other");
		const policy = (await readKernelRequestPolicy(context, "org-example"))!;
		let row = (await getHomeKernelRequest(db, "org-example", "run-one"))!;
		for (let i = 0; i < policy.maxProbeAttempts; i++)
			row = await reconcileHomeKernelRequest(context, row, policy);
		const project = vi.spyOn(requestQueries, "projectKernelRequestOnHomeRun");
		try {
			expect(await reconcileHomeKernelRequest(context, row, policy)).toEqual(
				row,
			);
			expect(project).not.toHaveBeenCalled();
			await db.update(kernelRuntimeRuns).set({
				metadata: { workItemId: "work-one", preserveConcurrentField: "kept" },
			});
			await reconcileHomeKernelRequest(context, row, policy);
			expect(project).toHaveBeenCalledTimes(1);
			expect(
				(await db.select().from(kernelRuntimeRuns))[0]?.metadata,
			).toMatchObject({
				preserveConcurrentField: "kept",
				kernelRequestAcceptance: row.snapshot,
			});
		} finally {
			project.mockRestore();
		}
	});
	it("recovers an old empty-check request after its probe budget was exhausted", async () => {
		const { context, db } = await fixture("revision-one", true);
		const policy = (await readKernelRequestPolicy(context, "org-example"))!;
		let row = (await getHomeKernelRequest(db, "org-example", "run-one"))!;
		for (const event of [
			{ kind: "file", workItemId: "work-one" },
			{ kind: "brief", revision: 1, checks: [] },
			{ kind: "start", attemptId: "attempt-one" },
			{ kind: "terminal", attemptId: "attempt-one", outcome: "succeeded" },
		] satisfies KernelRequestEvent[])
			row = await applyKernelRequestEvent(db, row, event, policy, now);
		for (let i = 0; i < policy.maxProbeAttempts; i++)
			row = await applyKernelRequestEvent(
				db,
				row,
				{
					kind: "checked",
					acceptanceKey: row.snapshot.acceptanceKey!,
					observations: [],
				},
				policy,
				now,
			);
		expect(row.snapshot).toMatchObject({
			state: "verifying",
			checks: [],
			outcome: "unknown",
			probeAttempts: 3,
		});
		const priorVersion = row.version;
		await db.insert(kernelRuntimeEvents).values({
			id: "reply-one",
			organizationId: "org-example",
			conversationId: "home-one",
			runId: "run-one",
			messageId: "answer-one",
			kind: "message.completed",
			payload: { role: "assistant", content: "The requested summary." },
			runtimeBackend: "custom",
			createdAt: now,
		});
		const final = await reconcileHomeKernelRequest(context, row, policy);
		expect(final.snapshot).toMatchObject({
			state: "learned",
			outcome: "verified",
			briefRevision: 2,
			attemptId: "attempt-one",
			checks: [{ kind: "home_response" }],
			probeAttempts: 1,
			delivery: { status: "acknowledged", receiptRef: "reply-one" },
		});
		expect(final.version).toBeGreaterThan(priorVersion);
		expect(await db.select().from(workAttempts)).toHaveLength(1);
		// The reply is its own receipt; no report message enters the chat.
		expect(await db.select().from(kernelRuntimeEvents)).toHaveLength(1);
	});
	it("waits for an unchecked delegation reply without exhausting probes, then verifies delivery only", async () => {
		const { context, db } = await fixture("revision-one", true);
		const policy = (await readKernelRequestPolicy(context, "org-example"))!;
		let row = (await getHomeKernelRequest(db, "org-example", "run-one"))!;
		for (let i = 0; i < 4; i++)
			row = await reconcileHomeKernelRequest(context, row, policy);
		expect(row.snapshot.state).toBe("running");
		expect(row.snapshot.probeAttempts).toBe(0);
		await db.insert(kernelRuntimeEvents).values({
			id: "reply-one",
			organizationId: "org-example",
			conversationId: "home-one",
			runId: "run-one",
			messageId: "answer-one",
			kind: "message.completed",
			payload: { role: "assistant", content: "The requested summary." },
			runtimeBackend: "custom",
			createdAt: now,
		});
		const final = await reconcileHomeKernelRequest(context, row, policy);
		expect(final.snapshot).toMatchObject({
			state: "learned",
			outcome: "verified",
			delivery: { status: "acknowledged", receiptRef: "reply-one" },
		});
		expect(final.snapshot.observations[0]?.limitations).toContain(
			"not factual correctness or external target state",
		);
		expect(await db.select().from(kernelRuntimeEvents)).toHaveLength(1);
	});
	it("captures all conversations by default and restricts new capture to a configured cohort", async () => {
		const { context, db } = await fixture();
		const capture = (runId: string, conversationId: string) =>
			captureHomeKernelRequest(context, {
				organizationId: "org-example",
				runId,
				conversationId,
			});
		expect(await capture("run-two", "home-two")).toBe("home:run-two");
		config.value.homeConversationIds = ["home-one"];
		try {
			expect(await capture("run-three", "home-three")).toBeUndefined();
			expect(await capture("run-four", "home-one")).toBe("home:run-four");
			config.value.homeConversationIds = [];
			expect(await capture("run-five", "home-one")).toBeUndefined();
			expect(
				await getHomeKernelRequest(db, "org-example", "run-three"),
			).toBeUndefined();
		} finally {
			delete config.value.homeConversationIds;
		}
	});
	it("rolls back new capture while draining existing requests outside the restored cohort", async () => {
		const { context, db } = await fixture();
		config.value.homeCaptureEnabled = false;
		config.value.homeConversationIds = [];
		try {
			expect(
				await captureHomeKernelRequest(context, {
					organizationId: "org-example",
					runId: "run-disabled",
					conversationId: "home-two",
				}),
			).toBeUndefined();
			await expect(
				captureHomeKernelRequest(context, {
					organizationId: "org-example",
					runId: "run-disabled-checks",
					conversationId: "home-two",
					checks: [
						{
							kind: "os_output_revision",
							outputId: "output-one",
							revisionId: "revision-one",
						},
					],
				}),
			).rejects.toThrow("not configured");
			expect(
				await getHomeKernelRequest(db, "org-example", "run-disabled"),
			).toBeUndefined();
			await db.update(kernelRequests).set({ nextDueAt: now });
			await reconcileDueHomeKernelRequests(context, "org-example");
			expect(
				(await getHomeKernelRequest(db, "org-example", "run-one"))?.snapshot
					.state,
			).toBe("learned");
		} finally {
			delete config.value.homeCaptureEnabled;
			delete config.value.homeConversationIds;
		}
	});
	it("defers the current version after a reader fails following a durable transition", async () => {
		const { context, db } = await fixture();
		await db
			.update(kernelRequests)
			.set({ sourceKind: "agent_session_request", nextDueAt: now });
		localRecovery.reconcile.mockImplementationOnce(async (_context, row) => {
			await transitionKernelRequest(db, {
				...row,
				expectedVersion: row.version,
				eventId: `${row.id}:${row.version + 1}`,
				nextAction: "read_source",
				nextDueAt: now,
				now,
			});
			throw new Error("source reader unavailable");
		});
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(await reconcileDueHomeKernelRequests(context, "org-example")).toBe(
				0,
			);
			const [row] = await db.select().from(kernelRequests);
			expect(row!.version).toBe(3);
			expect(row!.nextAction).toBe("restore_request_reader");
			expect(
				await listDueKernelRequestOrganizations(db, new Date().toISOString()),
			).toEqual([]);
			expect(await reconcileDueHomeKernelRequests(context, "org-example")).toBe(
				0,
			);
			expect(localRecovery.reconcile).toHaveBeenCalledTimes(1);
		} finally {
			warning.mockRestore();
		}
	});
	it("closes a request after its reader recovery attempts are exhausted", async () => {
		const { context, db } = await fixture();
		await db
			.update(kernelRequests)
			.set({ sourceKind: "agent_session_request", nextDueAt: now });
		config.value.maxReaderAttempts = 2;
		localRecovery.reconcile.mockImplementation(async () => {
			throw new Error("source reader unavailable");
		});
		const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			expect(await reconcileDueHomeKernelRequests(context, "org-example")).toBe(
				0,
			);
			let [row] = await db.select().from(kernelRequests);
			expect(row!.nextAction).toBe("restore_request_reader");
			expect(row!.snapshot.readerRecoveryAttempts).toBe(1);
			expect(row!.nextDueAt).not.toBeNull();

			await db.update(kernelRequests).set({ nextDueAt: now });
			expect(await reconcileDueHomeKernelRequests(context, "org-example")).toBe(
				0,
			);
			[row] = await db.select().from(kernelRequests);
			expect(row!.version).toBe(3);
			expect(row!.snapshot.state).toBe("cancelled");
			expect(row!.snapshot.readerRecoveryAttempts).toBe(2);
			expect(row!.nextAction).toBe("reader_recovery_exhausted");
			expect(row!.nextDueAt).toBeNull();

			expect(await reconcileDueHomeKernelRequests(context, "org-example")).toBe(
				0,
			);
			expect(localRecovery.reconcile).toHaveBeenCalledTimes(2);
			expect(
				await listDueKernelRequestOrganizations(db, new Date().toISOString()),
			).toEqual([]);
		} finally {
			warning.mockRestore();
			localRecovery.reconcile.mockReset();
			delete config.value.maxReaderAttempts;
		}
	});
	it.each([false, true])(
		"closes an exhausted legacy reader timer (responseOnly=%s)",
		async (responseOnly) => {
			const { context, db } = await fixture("revision-one", responseOnly);
			const initial = (await getHomeKernelRequest(
				db,
				"org-example",
				"run-one",
			))!;
			const snapshot = {
				...initial.snapshot,
				state: "verifying" as const,
				workItemId: "work-one",
				attemptId: "attempt-one",
				acceptanceKey: "legacy-acceptance",
				checks: responseOnly
					? [{ kind: "home_response" as const }]
					: initial.snapshot.checks,
				probeAttempts: config.value.maxProbeAttempts,
				outcome: "failed" as const,
				observations: [
					{
						checkerVersion: 1 as const,
						checkIndex: 0,
						inputDigest: "legacy-check",
						status: responseOnly ? ("unknown" as const) : ("pass" as const),
						observedVersion: responseOnly ? null : "revision-one",
						checkedAt: now,
						evidenceRefs: [],
						limitations: null,
					},
				],
			};
			// The Home reply is missing; its preflight returns unchanged too.
			await db.update(kernelRuntimeRuns).set({ outputMessageId: null });
			await db.update(kernelRequests).set({
				snapshot,
				nextAction: "restore_request_reader",
				nextDueAt: now,
			});
			expect(await reconcileDueHomeKernelRequests(context, "org-example")).toBe(
				0,
			);
			const closed = (await getHomeKernelRequest(
				db,
				"org-example",
				"run-one",
			))!;
			expect(closed.snapshot).toEqual({ ...snapshot, state: "cancelled" });
			expect(closed.nextAction).toBe("reader_recovery_exhausted");
			expect(closed.nextDueAt).toBeNull();
			expect(closed.version).toBe(initial.version + 1);
			expect(
				(await db.select().from(kernelRequestEvents)).at(-1)!.snapshot,
			).toEqual(closed.snapshot);
			expect(await reconcileDueHomeKernelRequests(context, "org-example")).toBe(
				0,
			);
			expect(
				(await getHomeKernelRequest(db, "org-example", "run-one"))!.version,
			).toBe(closed.version);
		},
	);
	it("keeps unexhausted readers and pending delivery scheduled", async () => {
		const { context, db } = await fixture();
		const initial = (await getHomeKernelRequest(db, "org-example", "run-one"))!;
		for (const [id, probeAttempts, delivery] of [
			["reader-pending", 2, null],
			[
				"delivery-pending",
				3,
				{
					intentId: "report-one",
					status: "pending" as const,
					receiptRef: null,
				},
			],
		] as const) {
			await db.insert(kernelRequests).values({
				...initial,
				id,
				sourceId: id,
				sourceKind: "agent_session_request",
				nextAction: "restore_request_reader",
				nextDueAt: now,
				snapshot: {
					...initial.snapshot,
					state: "verifying",
					probeAttempts,
					delivery,
				},
			});
		}
		localRecovery.reconcile.mockImplementation(async (_context, row) => row);
		try {
			await reconcileDueHomeKernelRequests(context, "org-example");
			const pending = (await db.select().from(kernelRequests)).filter(
				(r) => r.sourceKind === "agent_session_request",
			);
			expect(pending).toHaveLength(2);
			expect(
				pending.every(
					(r) => r.snapshot.state === "verifying" && r.nextDueAt !== null,
				),
			).toBe(true);
		} finally {
			localRecovery.reconcile.mockReset();
		}
	});
	it("reconciles a canonical successor before closing an exhausted reader", async () => {
		const { context, db } = await fixture();
		const initial = (await getHomeKernelRequest(db, "org-example", "run-one"))!;
		await db.update(kernelRequests).set({
			nextAction: "restore_request_reader",
			nextDueAt: now,
			snapshot: {
				...initial.snapshot,
				state: "verifying",
				workItemId: "work-one",
				attemptId: "previous-attempt",
				acceptanceKey: "previous-acceptance",
				probeAttempts: config.value.maxProbeAttempts,
				outcome: "failed",
			},
		});
		expect(await reconcileDueHomeKernelRequests(context, "org-example")).toBe(
			1,
		);
		const final = (await getHomeKernelRequest(db, "org-example", "run-one"))!;
		expect(final.snapshot).toMatchObject({
			state: "learned",
			attemptId: "attempt-one",
			outcome: "verified",
			probeAttempts: 1,
		});
		expect(final.nextAction).toBe("closed");
	});
	it("recovers overdue requests while leaving future and closed requests untouched", async () => {
		const { context, db } = await fixture();
		await db.update(kernelRequests).set({ nextDueAt: now });
		const row = (await getHomeKernelRequest(db, "org-example", "run-one"))!;
		for (const [sourceId, nextDueAt] of [
			["future", new Date(Date.now() + 86_400_000).toISOString()],
			["closed", null],
		] as const) {
			await db.insert(kernelRequests).values({
				...row,
				id: `home:${sourceId}`,
				sourceId,
				nextDueAt,
				snapshot: nextDueAt
					? row.snapshot
					: { ...row.snapshot, state: "learned" },
			});
		}
		expect(await reconcileDueHomeKernelRequests(context, "org-example")).toBe(
			1,
		);
		expect(
			(await getHomeKernelRequest(db, "org-example", "run-one"))?.snapshot
				.state,
		).toBe("learned");
		for (const sourceId of ["future", "closed"])
			expect(
				(await getHomeKernelRequest(db, "org-example", sourceId))?.version,
			).toBe(row.version);
	});
	it("loads canonical Home state once and keeps other adapters serial", async () => {
		const { context, db } = await fixture();
		await db.update(kernelRequests).set({ nextDueAt: now });
		const row = (await getHomeKernelRequest(db, "org-example", "run-one"))!;
		await db.insert(kernelRequests).values({
			...row,
			id: "home:run-two",
			sourceId: "run-two",
		});
		await db.insert(kernelRuntimeRuns).values({
			...(await db.select().from(kernelRuntimeRuns))[0]!,
			id: "run-two",
		});
		for (const sourceId of ["local-one", "local-two"])
			await db.insert(kernelRequests).values({
				...row,
				id: sourceId,
				sourceId,
				sourceKind: "agent_session_request",
			});
		let release!: () => void;
		const blocked = new Promise<void>((resolve) => {
			release = resolve;
		});
		const read = vi.spyOn(workQueries, "getWorkItemById");
		const runRead = vi.spyOn(runQueries, "getKernelRuntimeRun");
		localRecovery.reconcile
			.mockClear()
			.mockImplementation(async (_context, row) => {
				await blocked;
				return row;
			});
		const recovery = reconcileDueHomeKernelRequests(context, "org-example");
		try {
			await vi.waitFor(() =>
				expect(localRecovery.reconcile).toHaveBeenCalledTimes(1),
			);
			release();
			expect(await recovery).toBe(2);
			expect(localRecovery.reconcile).toHaveBeenCalledTimes(2);
			expect(read).not.toHaveBeenCalled();
			expect(runRead).not.toHaveBeenCalled();
			const rows = await db.select().from(kernelRequests);
			expect(
				rows
					.filter((r) => r.sourceKind === "home")
					.every((r) => r.snapshot.state === "learned"),
			).toBe(true);
			// Unchanged sources only move their timer: no new version.
			const local = rows.filter(
				(r) => r.sourceKind === "agent_session_request",
			);
			expect(local.map((r) => r.version)).toEqual([row.version, row.version]);
			expect(local.every((r) => r.nextDueAt! > now)).toBe(true);
			expect(
				await listDueKernelRequestOrganizations(db, new Date().toISOString()),
			).toEqual([]);
		} finally {
			release();
			await recovery;
			read.mockRestore();
			runRead.mockRestore();
			localRecovery.reconcile.mockReset();
		}
	});
	it("rotates repository sources across ticks and backs off unchanged requests", async () => {
		const { context, db } = await fixture();
		const row = (await getHomeKernelRequest(db, "org-example", "run-one"))!;
		for (const id of ["repo-first", "repo-second"])
			await db.insert(kernelRequests).values({
				...row,
				id,
				sourceId: id,
				sourceKind: "agent_session_request",
				nextDueAt: now,
				snapshot: {
					...row.snapshot,
					checks: [
						{
							kind: "repository_delivery",
							targetId: "repo-one",
							surface: "api",
							commitSha: "a".repeat(40),
						},
					],
				},
			});
		localRecovery.reconcile
			.mockClear()
			.mockImplementation(async (_context, row) => row);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.parse(now) + 10_000);
		const realDateNow = Date.now.bind(Date);
		const dateNow = vi.spyOn(Date, "now").mockImplementation(() => {
			const current = realDateNow();
			vi.setSystemTime(current + 1);
			return current;
		});
		try {
			await reconcileDueHomeKernelRequests(context, "org-example");
			expect(localRecovery.reconcile).toHaveBeenCalledTimes(1);
			const first = (await db.select().from(kernelRequests)).find(
				(r) => r.id === "repo-first",
			)!;
			expect(
				Date.parse(first.nextDueAt!) - Date.parse(first.updatedAt),
			).toBeGreaterThanOrEqual(2 * config.value.retryMs);
			// A timer-only re-arm keeps the version, so it appends no history event.
			expect(first.version).toBe(row.version);
			await reconcileDueHomeKernelRequests(context, "org-example");
			expect(localRecovery.reconcile).toHaveBeenCalledTimes(2);
			expect(localRecovery.reconcile.mock.calls[1]![1].id).toBe("repo-second");
		} finally {
			dateNow.mockRestore();
			vi.useRealTimers();
			localRecovery.reconcile.mockReset();
		}
	});
	it("keeps paused requests owned while yielding the bounded tenant recovery scan", async () => {
		const { context, db } = await fixture();
		await db.update(kernelRequests).set({
			nextDueAt: now,
			updatedAt: "2026-10-17T09:59:59.000Z",
		});
		config.value.enabled = false;
		try {
			expect(await reconcileDueHomeKernelRequests(context, "org-example")).toBe(
				1,
			);
			const row = (await getHomeKernelRequest(db, "org-example", "run-one"))!;
			expect(row.snapshot.state).toBe("received");
			expect(row.nextOwner).toBe("kernel-example");
			expect(row.nextAction).toBe("restore_request_coordinator_configuration");
			expect(Date.parse(row.nextDueAt!)).toBeGreaterThan(Date.now());
			expect(
				await listDueKernelRequestOrganizations(db, new Date().toISOString()),
			).toEqual([]);
		} finally {
			config.value.enabled = true;
		}
	});
});
