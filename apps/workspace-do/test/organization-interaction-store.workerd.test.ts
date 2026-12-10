import { env, runInDurableObject } from "cloudflare:test";
import type { WorkInteraction } from "@tedix/db/schema/work-factory";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { beforeEach, expect, test } from "vite-plus/test";
import type { OrganizationInteractionStore } from "../src/organization-interaction-store";
import { createDbQueryClient } from "@tedix/db/query-client";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { organizations } from "@tedix/db/schema/organizations";
import { workDue } from "@tedix/db/schema/work-due";
import { claimWorkDue } from "@tedix/db/queries/work-due";
import { eq } from "drizzle-orm";
import { tedis } from "@tedix/db/schema/tedis";
import { tediApprovalRequests } from "@tedix/db/schema/approvals";
import {
	commitmentWakeOutbox,
	workAttemptMessages,
	workAttemptOutcomes,
	workAttemptSteps,
	workAttempts,
	workEvents,
	workItemComments,
	workEvidence,
	workItems,
	workItemRelations,
} from "@tedix/db/schema/work-items";
import { projects } from "@tedix/db/schema/projects";
import { workItemSources } from "@tedix/db/schema/work-item-sources";
import {
	addWorkItemRelation,
	listActiveWorkItemBlockers,
} from "@tedix/db/queries/work-items/relations";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "@tedix/db/schema/external-agent-identity";
import {
	workAdmissions,
	workBudgetEnvelopes,
	workBudgetReservations,
	workResourceReservations,
	workResourcePools,
	workApprovalDecisions,
	workApprovalProposals,
	workInteractions,
	workInteractionResponses,
	workInteractionDeliveries,
	workInteractionReplyDrafts,
} from "@tedix/db/schema/work-factory";
import {
	cancelWorkInteraction,
	listWorkInteractionResponses,
	respondToWorkInteraction,
} from "@tedix/db/queries/work-items/interactions";
import { listWorkInteractionDeliveries } from "@tedix/db/queries/work-items/interaction-deliveries";

const now = "2026-12-01T12:00:00.000Z";
const orgId = "interaction-pilot";
const otherOrg = "other-organization";
const interaction = {
	id: "request",
	orgId,
	workItemId: null,
	caseId: null,
	projectId: "project",
	kind: "coordination",
	status: "open",
	subject: "Coordination",
	prompt: "Record the result",
	creatorType: "user",
	creatorId: "creator",
	creatorSessionId: null,
	creatorExternalSessionKey: null,
	targetType: "user",
	targetId: "respondent",
	dueAt: null,
	expiresAt: null,
	resolutionFence: null,
	createdAt: now,
	resolvedAt: null,
	cancelledAt: null,
	expiredAt: null,
	version: 1,
	metadata: {},
} satisfies WorkInteraction;

type StoreMethods = Pick<
	OrganizationInteractionStore,
	| "readInteraction"
	| "readHistory"
	| "listInteractionIndex"
	| "restoreInteraction"
	| "respond"
	| "pilotRead"
	| "pilotRespond"
	| "pilotDecideApproval"
	| "pilotApprovalInbox"
	| "pilotTediApprovalPayloads"
	| "pilotAttemptClaim"
	| "pilotAttemptConfirm"
	| "pilotAttemptRelease"
	| "pilotAttemptHeartbeat"
	| "pilotAttemptSettle"
	| "pilotAttemptReplay"
	| "pilotResourceReserve"
	| "pilotAgentSessionRecord"
	| "pilotAgentSessionRevoke"
	| "pilotAgentSessionEntry"
	| "pilotDispatchShadowSample"
	| "pilotWorkRecordSync"
	| "pilotWorkRecordParity"
	| "pilotWorkRecordExport"
	| "pilotWorkRecordRestore"
>;
type StoreStub = {
	[Method in keyof StoreMethods]: (
		...args: Parameters<StoreMethods[Method]>
	) => Promise<Awaited<ReturnType<StoreMethods[Method]>>>;
};

function store(owner: string) {
	const { ORGANIZATION_INTERACTIONS } = env as unknown as {
		ORGANIZATION_INTERACTIONS: DurableObjectNamespace;
	};
	return durableObjectStubByName(
		ORGANIZATION_INTERACTIONS,
		env,
		`org:${owner}`,
	) as unknown as StoreStub & DurableObjectStub;
}

const all = { limit: 201 };

beforeEach(async () => {
	for (const table of [
		workItems,
		workAttempts,
		workEvents,
		workItemComments,
		workAttemptMessages,
		workAttemptOutcomes,
		workAttemptSteps,
		workAdmissions,
		workBudgetEnvelopes,
		workResourceReservations,
		workBudgetReservations,
		workApprovalProposals,
		workApprovalDecisions,
		workInteractions,
		workInteractionResponses,
		workInteractionDeliveries,
		workInteractionReplyDrafts,
		organizationMembers,
		tedis,
		externalAgentPrincipals,
		externalAgentSessions,
	]) {
		for (const ddl of tableDdl(table, { foreignKeys: false }))
			await env.DB.prepare(ddl).run();
	}
	const bindings = env as unknown as Record<
		"APPROVAL_TEST_TRIGGERS" | "INTERACTION_TEST_TRIGGERS",
		string
	>;
	for (const source of [
		bindings.APPROVAL_TEST_TRIGGERS,
		bindings.INTERACTION_TEST_TRIGGERS,
	]) {
		for (const trigger of JSON.parse(source) as string[])
			await env.DB.prepare(trigger).run();
	}
});

test("compares mixed-tenant dispatch, refuses an old summary, and rebuilds lost shadow state", async () => {
	for (const table of [
		organizations,
		workDue,
		workEvidence,
		workItemRelations,
		workResourcePools,
		tediApprovalRequests,
	]) {
		for (const ddl of tableDdl(table, { foreignKeys: false }))
			await env.DB.prepare(ddl).run();
	}
	const db = createDbQueryClient(env.DB);
	const next = "2026-12-01T12:02:00.000Z";
	const future = "2026-12-01T12:10:00.000Z";
	await db
		.insert(organizations)
		.values([orgId, otherOrg].map((id) => ({ id, name: id, slug: id })));
	await db.insert(workItems).values(
		[orgId, otherOrg].map((id) => ({
			id: `work-${id}`,
			orgId: id,
			title: "Work",
			disposition: "accepted" as const,
			executorType: "external_agent" as const,
			executorId: "lane",
			dispatchState: "ready" as const,
			createdAt: now,
			startAt: id === orgId ? null : future,
		})),
	);
	await db.insert(workDue).values([
		{ orgId, kind: "lane-stale", objectId: "ready", dueAt: now },
		{ orgId, kind: "lane-stale", objectId: "future", dueAt: future },
		{
			orgId,
			kind: "lane-stale",
			objectId: "claimed",
			dueAt: now,
			leaseUntil: future,
		},
		{ orgId: otherOrg, kind: "lane-stale", objectId: "ready", dueAt: now },
	]);
	await db.insert(workResourcePools).values(
		[orgId, otherOrg].map((id) => ({
			id: `pool-${id}`,
			orgId: id,
			resourceKey: "runner",
			allocationMode: "exclusive" as const,
			capacity: 1,
			createdAt: now,
		})),
	);
	await db.insert(workResourceReservations).values({
		id: "busy",
		orgId,
		workItemId: `work-${orgId}`,
		admissionId: "admission",
		poolId: `pool-${orgId}`,
		poolVersion: 1,
		resourceKey: "runner",
		quantity: 1,
		reservedAt: now,
		expiresAt: next,
	});

	const primary = store(orgId);
	const first = await primary.pilotDispatchShadowSample({
		orgId,
		now,
		previous: null,
	});
	expect(first).toMatchObject({
		summary: { ready: 1, dispatchable: 1, due: 1, saturated: 1 },
		mismatches: 0,
		truncated: false,
		restored: false,
	});
	const second = await store(otherOrg).pilotDispatchShadowSample({
		orgId: otherOrg,
		now,
		previous: null,
	});
	expect(second).toMatchObject({
		summary: { ready: 0, dispatchable: 0, due: 1, saturated: 0 },
		mismatches: 0,
	});
	await runInDurableObject(primary, async (instance) => {
		await expect(
			(instance as unknown as StoreMethods).pilotDispatchShadowSample({
				orgId: otherOrg,
				now,
				previous: null,
			}),
		).rejects.toThrow("organization mismatch");
	});
	expect(
		(await claimWorkDue(db, now, future))
			.map((row) => [row.orgId, row.objectId])
			.sort(),
	).toEqual(
		[
			[orgId, "ready"],
			[otherOrg, "ready"],
		].sort(),
	);

	await db
		.update(workItems)
		.set({ startAt: future, version: 2 })
		.where(eq(workItems.id, `work-${orgId}`));
	const changed = await primary.pilotDispatchShadowSample({
		orgId,
		now: next,
		previous: first.summary,
	});
	expect(changed).toMatchObject({
		summary: { ready: 0, dispatchable: 0, due: 0, saturated: 0 },
		staleSummaryRefused: true,
		previousCandidatesRefused: 1,
		restored: false,
	});
	await runInDurableObject(primary, async (_instance, state) => {
		expect(
			state.storage.sql.exec("SELECT * FROM attempt_leases").toArray(),
		).toEqual([]);
		state.storage.sql.exec(
			"DELETE FROM dispatch_shadow_snapshot; DELETE FROM dispatch_shadow_work;",
		);
	});
	expect(
		await primary.pilotDispatchShadowSample({
			orgId,
			now: future,
			previous: changed.summary,
		}),
	).toMatchObject({
		summary: { ready: 1, dispatchable: 1, due: 3, saturated: 0 },
		mismatches: 0,
		restored: true,
		staleSummaryRefused: true,
	});
});

test("rebuilds the exact approval receipt after a retry and keeps the inbox in sync", async () => {
	const db = createDbQueryClient(env.DB);
	await db.insert(organizationMembers).values({
		id: "approver-membership",
		organizationId: orgId,
		userId: "approver",
		descopeUserId: "approver-sub",
		email: "approver@example.test",
		role: "member",
		status: "active",
	});
	await db.insert(workItems).values({
		id: "work",
		orgId,
		title: "Review Work",
		version: 1,
		createdAt: now,
	});
	const proposal = {
		id: "approval",
		orgId,
		workItemId: "work",
		workItemVersion: 1,
		action: "admission",
		authorityKey: "deploy:production",
		proposal: {},
		requesterType: "system",
		requesterId: "tedix",
		approverType: "user",
		approverId: "approver",
		rationale: "Review Work",
		createdAt: now,
		expiresAt: "2026-12-02T12:00:00.000Z",
	} satisfies typeof workApprovalProposals.$inferInsert;
	await db.insert(workApprovalProposals).values([
		proposal,
		{ ...proposal, id: "stale", workItemVersion: 2 },
		{
			...proposal,
			id: "self",
			authorityKey: "work:self",
			requesterType: "user",
			requesterId: "approver",
		},
	]);
	const owner = store(orgId);
	const input = {
		id: "receipt",
		orgId,
		proposalId: proposal.id,
		expectedVersion: 1,
		deciderId: proposal.approverId,
		deciderType: "user",
		decision: "approved",
		rationale: "Reviewed the current revision",
		now,
	} as const;
	const saved = await owner.pilotDecideApproval(input);
	if ("error" in saved) throw new Error(saved.error.message);
	expect(saved).toMatchObject({
		receipt: {
			decision: { id: input.id },
			proposal: { status: "approved", version: 2 },
		},
	});
	await runInDurableObject(owner, (_object, state) => {
		state.storage.sql.exec("DELETE FROM work_approval_receipts");
	});
	expect(await owner.pilotDecideApproval({ ...input, id: "retry" })).toEqual(
		saved,
	);
	const page = await owner.pilotApprovalInbox({
		orgId,
		proposalId: proposal.id,
		party: { type: "user", id: input.deciderId, role: "approver" },
		observedAt: now,
	});
	expect(page.data).toMatchObject([saved.receipt]);
	for (const update of [
		{ proposalId: "stale" },
		{ expectedVersion: 2 },
		{ rationale: "Different approval" },
	]) {
		expect(
			await owner.pilotDecideApproval({ ...input, ...update, id: "mismatch" }),
		).toMatchObject({
			error: { code: "CONFLICT" },
		});
	}
	expect(
		await owner.pilotDecideApproval({
			...input,
			id: "self-receipt",
			proposalId: "self",
		}),
	).toMatchObject({
		error: { code: "INVALID_PRINCIPAL" },
	});
	expect(await db.select().from(workApprovalDecisions)).toHaveLength(1);
});

// Assert expected failures inside workerd so its RPC proxy does not report them
// as unhandled rejections.
function expectRefused(
	stub: DurableObjectStub,
	operation: (store: StoreMethods) => unknown,
	message: string,
) {
	return runInDurableObject(stub, (instance) => {
		expect(() => operation(instance as unknown as StoreMethods)).toThrow(
			message,
		);
	});
}

test("keeps the original tedi proposal across retries and rejects changes or another organization", async () => {
	const owner = store(orgId);
	const proposal = {
		id: "tool-approval",
		payload: {
			kind: "home_tool_write",
			organizationId: orgId,
			args: { description: "Exact proposal", items: ["first", "second"] },
		},
	};
	const [first, replay] = await Promise.all([
		owner.pilotTediApprovalPayloads(orgId, [proposal]),
		owner.pilotTediApprovalPayloads(orgId, [proposal]),
	]);
	expect(first).toEqual([proposal]);
	expect(replay).toEqual(first);
	await runInDurableObject(owner, async (instance) => {
		const runtime = instance as unknown as StoreMethods;
		await expect(
			runtime.pilotTediApprovalPayloads(orgId, [
				{ ...proposal, payload: { ...proposal.payload, args: {} } },
			]),
		).rejects.toThrow("proposal payload changed");
		await expect(
			runtime.pilotTediApprovalPayloads(otherOrg, [proposal]),
		).rejects.toThrow("pilot is not enabled");
	});
	await expect(
		owner.pilotTediApprovalPayloads(orgId, [proposal]),
	).resolves.toEqual(first);
});

test("commits one response and delivery, replays it, and restores exact tenant history", async () => {
	const owner = store(orgId);
	const other = store(otherOrg);
	const seed = { interaction, children: [] };
	await owner.restoreInteraction(orgId, seed);
	await other.restoreInteraction(otherOrg, {
		interaction: { ...interaction, orgId: otherOrg },
		children: [],
	});

	const input = {
		id: "response-a",
		interactionId: interaction.id,
		expectedVersion: 1,
		responderId: interaction.targetId,
		body: "Ready",
		resolvesRequest: true,
		now,
	};
	await expectRefused(
		owner,
		(object) => object.respond(orgId, { ...input, responderId: "wrong-user" }),
		"pilot response scope",
	);
	const [winner, duplicate] = await Promise.all([
		owner.respond(orgId, input),
		owner.respond(orgId, input),
	]);
	expect([winner.replayed, duplicate.replayed].sort()).toEqual([false, true]);
	expect(duplicate.response).toEqual(winner.response);
	await expectRefused(
		owner,
		(object) => object.respond(orgId, { ...input, id: "response-b" }),
		"version check",
	);

	const stored = await owner.readInteraction(orgId, interaction.id);
	if (!stored) throw new Error("Missing stored interaction");
	expect(stored.interaction).toMatchObject({ status: "resolved", version: 2 });
	expect(stored.children).toEqual([
		{
			response: winner.response,
			delivery: {
				orgId,
				interactionId: interaction.id,
				responseId: input.id,
				deliveredAt: now,
				deliveredVia: null,
				acknowledgedAt: null,
				handoffTo: null,
				handoffRef: null,
				updatedAt: now,
			},
		},
	]);
	await expect(
		owner.respond(orgId, { ...input, now: "2026-12-01T12:01:00.000Z" }),
	).resolves.toEqual({
		response: winner.response,
		replayed: true,
	});
	await expectRefused(
		owner,
		(object) => object.respond(orgId, { ...input, body: "Different answer" }),
		"already used",
	);
	await expectRefused(
		other,
		(object) => object.readInteraction(orgId, interaction.id),
		"organization mismatch",
	);
	await expectRefused(
		other,
		(object) => object.respond(orgId, input),
		"organization mismatch",
	);
	await expectRefused(
		other,
		(object) => object.restoreInteraction(otherOrg, stored),
		"ownership or version mismatch",
	);
	await expect(
		other.readInteraction(otherOrg, interaction.id),
	).resolves.toMatchObject({
		interaction: { orgId: otherOrg, status: "open", version: 1 },
		children: [],
	});

	const archived = {
		...stored,
		interaction: { ...stored.interaction, id: "historical-request" },
		children: stored.children.map(({ response, delivery }) => ({
			response: {
				...response,
				id: "historical-response",
				interactionId: "historical-request",
			},
			delivery: delivery && {
				...delivery,
				responseId: "historical-response",
				interactionId: "historical-request",
			},
		})),
	};
	// A conflicting child must roll back the parent insert.
	await expectRefused(
		owner,
		(object) =>
			object.restoreInteraction(orgId, {
				...archived,
				children: archived.children.map(({ response }) => ({
					response: { ...response, id: input.id },
					delivery: null,
				})),
			}),
		"UNIQUE",
	);
	await expect(
		owner.readInteraction(orgId, archived.interaction.id),
	).resolves.toBeNull();
	await expect(owner.restoreInteraction(orgId, archived)).resolves.toEqual({
		replayed: false,
	});
	await expect(owner.restoreInteraction(orgId, archived)).resolves.toEqual({
		replayed: true,
	});
	await expect(
		owner.readInteraction(orgId, archived.interaction.id),
	).resolves.toEqual(archived);
	await expect(owner.readInteraction(orgId, interaction.id)).resolves.toEqual(
		stored,
	);
	await expect(owner.listInteractionIndex(orgId, "", 1)).resolves.toEqual({
		orgId,
		entries: [
			{
				id: archived.interaction.id,
				version: 2,
				status: "resolved",
				dueAt: null,
				createdAt: now,
			},
		],
		next: archived.interaction.id,
	});
	await expect(
		owner.listInteractionIndex(orgId, archived.interaction.id, 1),
	).resolves.toEqual({
		orgId,
		entries: [
			{
				id: interaction.id,
				version: 2,
				status: "resolved",
				dueAt: null,
				createdAt: now,
			},
		],
		next: null,
	});
	await expectRefused(
		other,
		(object) => object.listInteractionIndex(orgId, "", 1),
		"organization mismatch",
	);
});

test("serves shared history of any length, mirrors the local CAS with its receipt, and restores a lost copy", async () => {
	const db = createDbQueryClient(env.DB);
	await db.insert(organizationMembers).values({
		id: "respondent-membership",
		organizationId: orgId,
		userId: "respondent",
		descopeUserId: "respondent-sub",
		email: "respondent@example.test",
		role: "member",
		status: "active",
	});
	for (const id of ["live-request", "cancel-race", "closing", "faulty", "long"])
		await db
			.insert(workInteractions)
			.values({ ...interaction, id, projectId: null });
	const owner = store(orgId);
	const shared = async (interactionId: string) => ({
		responses: await listWorkInteractionResponses(db, {
			orgId,
			interactionId,
			limit: 1000,
		}),
		deliveries: (
			await listWorkInteractionDeliveries(db, { orgId, interactionId })
		).sort((a, b) => a.responseId.localeCompare(b.responseId)),
	});
	const local = async (interactionId: string) => {
		const history = await owner.pilotRead(orgId, interactionId, all);
		return {
			responses: history.responses,
			deliveries: history.deliveries.sort((a, b) =>
				a.responseId.localeCompare(b.responseId),
			),
		};
	};
	const input = {
		id: "live-response",
		interactionId: "live-request",
		expectedVersion: 1,
		responderId: "respondent",
		body: "Ready",
		resolvesRequest: false,
		now,
	};
	const [saved, replay] = await Promise.all([
		owner.pilotRespond(orgId, input),
		owner.pilotRespond(orgId, input),
	]);
	expect([saved.replayed, replay.replayed].sort()).toEqual([false, true]);
	expect(saved.response).toEqual(replay.response);
	expect(await local(input.interactionId)).toEqual(
		await shared(input.interactionId),
	);
	expect((await shared(input.interactionId)).deliveries).toHaveLength(1);
	await runInDurableObject(owner, async (instance) => {
		await expect(
			(instance as unknown as StoreMethods).pilotRespond(orgId, {
				...input,
				body: "Changed",
			}),
		).rejects.toThrow("already used");
		await expect(
			(instance as unknown as StoreMethods).pilotRespond(orgId, {
				...input,
				id: "stale",
			}),
		).rejects.toThrow("version check");
	});

	// Crash after local commit, before publication. The next read finishes the mirror.
	await runInDurableObject(owner, (instance, state) => {
		(instance as unknown as StoreMethods).respond(orgId, {
			...input,
			id: "pending",
			expectedVersion: 2,
		});
		state.storage.sql.exec(
			"INSERT INTO pending_mirrors VALUES (?, ?)",
			input.interactionId,
			"pending",
		);
	});
	const recovered = await owner.pilotRead(orgId, input.interactionId, all);
	expect(recovered.interaction.version).toBe(3);
	expect(recovered.responses.map((row) => row.id).sort()).toEqual([
		"live-response",
		"pending",
	]);
	expect(await local(input.interactionId)).toEqual(
		await shared(input.interactionId),
	);
	await cancelWorkInteraction(db, {
		orgId,
		interactionId: input.interactionId,
		expectedVersion: 3,
		actor: { type: "user", id: "respondent" },
		now,
	});
	expect(
		(await owner.pilotRead(orgId, input.interactionId, all)).interaction,
	).toMatchObject({ status: "cancelled", version: 4 });

	// A shared cancellation wins before the pending local response is mirrored.
	await owner.pilotRead(orgId, "cancel-race", all);
	await runInDurableObject(owner, (instance, state) => {
		(instance as unknown as StoreMethods).respond(orgId, {
			...input,
			id: "loser",
			interactionId: "cancel-race",
		});
		state.storage.sql.exec(
			"INSERT INTO pending_mirrors VALUES ('cancel-race', 'loser')",
		);
	});
	await cancelWorkInteraction(db, {
		orgId,
		interactionId: "cancel-race",
		expectedVersion: 1,
		actor: { type: "user", id: "respondent" },
		now,
	});
	expect(await owner.pilotRead(orgId, "cancel-race", all)).toMatchObject({
		interaction: { status: "cancelled", version: 2 },
		responses: [],
	});

	// A failed receipt write never reports success, on either store. The
	// response rolls back with it, and an exact retry succeeds once fixed.
	await env.DB.prepare(
		"CREATE TRIGGER receipt_fault BEFORE INSERT ON work_interaction_deliveries BEGIN SELECT RAISE(ABORT, 'receipt fault'); END",
	).run();
	const faulty = { ...input, id: "faulty-response", interactionId: "faulty" };
	await expect(
		respondToWorkInteraction(db, {
			id: "shared-faulty",
			orgId,
			interactionId: "faulty",
			expectedVersion: 1,
			responder: { type: "user", id: "respondent" },
			responseKind: "coordination_update",
			body: "Ready",
			resolvesRequest: false,
			metadata: { delivery: "none" },
			now,
		}),
	).rejects.toThrow("receipt fault");
	await runInDurableObject(owner, async (instance) => {
		const object = instance as unknown as StoreMethods;
		await expect(object.pilotRespond(orgId, faulty)).rejects.toThrow();
		await expect(object.pilotRespond(orgId, faulty)).rejects.toThrow();
	});
	expect(await shared("faulty")).toEqual({ responses: [], deliveries: [] });
	await env.DB.prepare("DROP TRIGGER receipt_fault").run();
	const fixed = await owner.pilotRespond(orgId, faulty);
	expect(fixed.request.version).toBe(2);
	expect(await shared("faulty")).toMatchObject({
		responses: [fixed.response],
		deliveries: [{ responseId: faulty.id }],
	});
	// A response saved before receipts shared its batch gets one on retry.
	await env.DB.prepare(
		"DELETE FROM work_interaction_deliveries WHERE response_id = ?",
	)
		.bind(faulty.id)
		.run();
	expect((await owner.pilotRespond(orgId, faulty)).replayed).toBe(true);
	expect((await shared("faulty")).deliveries).toHaveLength(1);

	const closing = {
		...input,
		id: "closed-response",
		interactionId: "closing",
		resolvesRequest: true,
	};
	const closed = await owner.pilotRespond(orgId, closing);
	expect(closed.request).toMatchObject({ status: "resolved", version: 2 });
	expect((await owner.pilotRespond(orgId, closing)).response).toEqual(
		closed.response,
	);
	// Crash after publication: history remains readable if the author later leaves.
	await runInDurableObject(owner, (_instance, state) => {
		state.storage.sql.exec(
			"INSERT INTO pending_mirrors VALUES ('closing', 'closed-response')",
		);
	});
	await env.DB.prepare(
		"UPDATE organization_members SET status='deactivated'",
	).run();
	expect((await owner.pilotRead(orgId, "closing", all)).responses).toEqual([
		closed.response,
	]);
	await env.DB.prepare("UPDATE organization_members SET status='active'").run();

	// History past one adoption page stays readable page by page and writable.
	const total = 205;
	for (let version = 1; version <= total; version++)
		await respondToWorkInteraction(db, {
			id: `long-${String(version).padStart(3, "0")}`,
			orgId,
			interactionId: "long",
			expectedVersion: version,
			responder: { type: "user", id: "respondent" },
			responseKind: "coordination_update",
			body: `Update ${version}`,
			resolvesRequest: false,
			metadata: { delivery: "none" },
			now,
		});
	const first = await owner.pilotRead(orgId, "long", { limit: 101 });
	expect(first.interaction.version).toBe(total + 1);
	expect(first.responses).toEqual(
		await listWorkInteractionResponses(db, {
			orgId,
			interactionId: "long",
			limit: 101,
		}),
	);
	const cursor = first.responses[99]!;
	expect(
		(
			await owner.pilotRead(orgId, "long", {
				limit: 101,
				after: { at: cursor.respondedAt, id: cursor.id },
			})
		).responses,
	).toEqual(
		await listWorkInteractionResponses(db, {
			orgId,
			interactionId: "long",
			limit: 101,
			afterRespondedAt: cursor.respondedAt,
			afterId: cursor.id,
		}),
	);
	const next = await owner.pilotRespond(orgId, {
		...input,
		id: "long-next",
		interactionId: "long",
		expectedVersion: total + 1,
	});
	expect(next.request.version).toBe(total + 2);
	const longShared = await shared("long");
	expect(longShared.responses).toHaveLength(total + 1);
	expect(longShared.deliveries).toHaveLength(total + 1);

	// A lost copy is restored from the shared store on the next call.
	await runInDurableObject(owner, (_instance, state) => {
		state.storage.sql.exec("DELETE FROM responses");
		state.storage.sql.exec("DELETE FROM interactions");
	});
	const restoredPage = await owner.pilotRead(orgId, "long", {
		limit: 201,
		after: { at: cursor.respondedAt, id: cursor.id },
	});
	expect(restoredPage.responses).toEqual(longShared.responses.slice(100, 301));
	expect(
		(await owner.readInteraction(orgId, "long"))?.children.every(
			(child) => child.delivery !== null,
		),
	).toBe(true);

	await runInDurableObject(store(otherOrg), async (instance) => {
		await expect(
			(instance as unknown as StoreMethods).pilotRead(
				orgId,
				"live-request",
				all,
			),
		).rejects.toThrow("organization mismatch");
		await expect(
			(instance as unknown as StoreMethods).pilotRead(
				otherOrg,
				"live-request",
				all,
			),
		).rejects.toThrow("pilot is not enabled");
	});
});

const lease = {
	executorType: "external_agent",
	executorId: "agent",
	sessionId: "session",
	externalSessionKey: "codex:one",
} as const;

async function seedAttempt(id: string, attemptId: string, expiresAt: string) {
	const db = createDbQueryClient(env.DB);
	await db.insert(workItems).values({
		id,
		orgId,
		title: id,
		version: 1,
		createdAt: now,
	});
	await db.insert(workAttempts).values({
		id: attemptId,
		orgId,
		workItemId: id,
		executorType: lease.executorType,
		executorId: lease.executorId,
		executorSessionId: lease.sessionId,
		externalSessionKey: lease.externalSessionKey,
		attemptNumber: 1,
		runtimeState: "running",
		startedAt: now,
		heartbeatAt: now,
		expiresAt,
		version: 1,
		metadata: {},
	});
}

test("parallel claims yield one fence and stale callers fail before the shared store", async () => {
	const owner = store(orgId);
	const claims = await Promise.all(
		["a", "b", "c"].map((executorId) =>
			owner.pilotAttemptClaim({
				...lease,
				executorId,
				orgId,
				workItemId: "claimed",
				now,
			}),
		),
	);
	const winners = claims.filter((claim) => "ok" in claim);
	expect(winners).toHaveLength(1);
	expect(claims.filter((claim) => "error" in claim)).toHaveLength(2);
	const { fence } = (winners[0] as { ok: { fence: string } }).ok;

	await seedAttempt("claimed", "attempt", "2026-12-01T12:05:00.000Z");
	const confirm = {
		orgId,
		workItemId: "claimed",
		fence,
		attemptId: "attempt",
		expiresAt: "2026-12-01T12:05:00.000Z",
	};
	expect(await owner.pilotAttemptConfirm({ ...confirm, fence: "old" })).toEqual(
		{
			error: expect.objectContaining({ code: "STALE_ATTEMPT" }),
		},
	);
	expect(await owner.pilotAttemptConfirm(confirm)).toEqual({
		ok: { confirmed: true },
	});

	const beat = {
		orgId,
		workItemId: "claimed",
		executor: { type: "external_agent", id: "a" },
		sessionId: lease.sessionId,
		externalSessionKey: lease.externalSessionKey,
		leaseTtlMs: 60_000,
		heartbeatAt: "2026-12-01T12:01:00.000Z",
	} as const;
	const holder = claims.findIndex((claim) => "ok" in claim);
	const executorId = ["a", "b", "c"][holder]!;
	expect(
		await owner.pilotAttemptHeartbeat({
			...beat,
			attemptId: "older-attempt",
			executor: { type: "external_agent", id: executorId },
		}),
	).toEqual({ error: expect.objectContaining({ code: "STALE_ATTEMPT" }) });
	expect(
		await owner.pilotAttemptHeartbeat({
			...beat,
			attemptId: "attempt",
			executor: { type: "external_agent", id: "stranger" },
		}),
	).toEqual({ error: expect.objectContaining({ code: "STALE_ATTEMPT" }) });

	// A live lease refuses a new claim; a released claim can be taken again.
	const later = "2026-12-01T12:02:00.000Z";
	expect(
		await owner.pilotAttemptClaim({
			...lease,
			orgId,
			workItemId: "claimed",
			now: later,
		}),
	).toEqual({ error: expect.objectContaining({ code: "NOT_READY" }) });
	const free = await owner.pilotAttemptClaim({
		...lease,
		orgId,
		workItemId: "free",
		now,
	});
	if (!("ok" in free)) throw new Error("expected a claim");
	expect(
		await owner.pilotAttemptRelease({
			orgId,
			workItemId: "free",
			fence: free.ok.fence,
		}),
	).toEqual({ released: true });
	expect(
		await owner.pilotAttemptClaim({
			...lease,
			orgId,
			workItemId: "free",
			now,
		}),
	).toEqual({ ok: { fence: expect.any(String) } });
});

test("an expired lease can be claimed and its old holder fails", async () => {
	const owner = store(orgId);
	await seedAttempt("settled", "settled-attempt", "2026-12-01T12:05:00.000Z");
	const claimed = await owner.pilotAttemptClaim({
		...lease,
		orgId,
		workItemId: "settled",
		now,
	});
	if (!("ok" in claimed)) throw new Error("expected a claim");
	await owner.pilotAttemptConfirm({
		orgId,
		workItemId: "settled",
		fence: claimed.ok.fence,
		attemptId: "settled-attempt",
		expiresAt: "2026-12-01T12:05:00.000Z",
	});
	// After expiry another caller takes the slot with a new fence.
	const taken = await owner.pilotAttemptClaim({
		...lease,
		executorId: "next",
		orgId,
		workItemId: "settled",
		now: "2026-12-01T12:06:00.000Z",
	});
	expect(taken).toEqual({ ok: { fence: expect.any(String) } });
	expect(
		await owner.pilotAttemptHeartbeat({
			orgId,
			workItemId: "settled",
			attemptId: "settled-attempt",
			executor: { type: "external_agent", id: lease.executorId },
			sessionId: lease.sessionId,
			externalSessionKey: lease.externalSessionKey,
			leaseTtlMs: 60_000,
			heartbeatAt: "2026-12-01T12:06:30.000Z",
		}),
	).toEqual({ error: expect.objectContaining({ code: "STALE_ATTEMPT" }) });
});

test("a retried settlement returns the first receipt without a second write", async () => {
	const owner = store(orgId);
	await seedAttempt("retry", "retry-attempt", "2026-12-01T12:05:00.000Z");
	const claimed = await owner.pilotAttemptClaim({
		...lease,
		orgId,
		workItemId: "retry",
		now,
	});
	if (!("ok" in claimed)) throw new Error("expected a claim");
	await owner.pilotAttemptConfirm({
		orgId,
		workItemId: "retry",
		fence: claimed.ok.fence,
		attemptId: "retry-attempt",
		expiresAt: "2026-12-01T12:05:00.000Z",
	});
	const settle = {
		orgId,
		workItemId: "retry",
		attemptId: "retry-attempt",
		executor: { type: "external_agent", id: lease.executorId },
		sessionId: lease.sessionId,
		externalSessionKey: lease.externalSessionKey,
		outcome: "failed",
		summary: "stopped",
		settledAt: "2026-12-01T12:02:00.000Z",
	} as const;
	const first = await owner.pilotAttemptSettle(settle);
	if (!("ok" in first)) throw new Error(JSON.stringify(first));
	expect(first.ok.replayed).toBe(false);
	const eventsAfterFirst = (
		await createDbQueryClient(env.DB).select().from(workEvents)
	).length;
	expect(eventsAfterFirst).toBeGreaterThan(0);
	const retry = await owner.pilotAttemptSettle({
		...settle,
		settledAt: "2026-12-01T12:03:00.000Z",
	});
	if (!("ok" in retry)) throw new Error(JSON.stringify(retry));
	expect(retry.ok.replayed).toBe(true);
	expect(retry.ok.attempt).toEqual(first.ok.attempt);
	const events = await createDbQueryClient(env.DB).select().from(workEvents);
	expect(events.length).toBe(eventsAfterFirst);
	expect(
		await owner.pilotAttemptSettle({ ...settle, outcome: "succeeded" }),
	).toEqual({ error: expect.objectContaining({ code: "STALE_ATTEMPT" }) });
});

test("a settlement whose receipt write was lost is recovered without a second charge", async () => {
	const owner = store(orgId);
	await seedAttempt("lost", "lost-attempt", "2026-12-01T12:05:00.000Z");
	const claimed = await owner.pilotAttemptClaim({
		...lease,
		orgId,
		workItemId: "lost",
		now,
	});
	if (!("ok" in claimed)) throw new Error("expected a claim");
	await owner.pilotAttemptConfirm({
		orgId,
		workItemId: "lost",
		fence: claimed.ok.fence,
		attemptId: "lost-attempt",
		expiresAt: "2026-12-01T12:05:00.000Z",
	});
	const settle = {
		orgId,
		workItemId: "lost",
		attemptId: "lost-attempt",
		executor: { type: "external_agent", id: lease.executorId },
		sessionId: lease.sessionId,
		externalSessionKey: lease.externalSessionKey,
		outcome: "failed",
		summary: "stopped",
		settledAt: "2026-12-01T12:02:00.000Z",
	} as const;
	expect(await owner.pilotAttemptReplay(settle)).toEqual({
		ok: { receipt: null },
	});
	// The shared store charged, then the organization write never happened.
	const { settleWorkItemAttempt } =
		await import("@tedix/db/queries/work-items/attempts");
	await settleWorkItemAttempt(createDbQueryClient(env.DB), settle);
	const events = (await createDbQueryClient(env.DB).select().from(workEvents))
		.length;
	const recovered = await owner.pilotAttemptReplay(settle);
	if (!("ok" in recovered) || !recovered.ok.receipt)
		throw new Error(JSON.stringify(recovered));
	expect(recovered.ok.receipt.replayed).toBe(true);
	const retry = await owner.pilotAttemptSettle(settle);
	if (!("ok" in retry)) throw new Error(JSON.stringify(retry));
	expect(retry.ok.replayed).toBe(true);
	expect(retry.ok.attempt).toEqual(recovered.ok.receipt.attempt);
	expect(
		(await createDbQueryClient(env.DB).select().from(workEvents)).length,
	).toBe(events);
	expect(
		await owner.pilotAttemptReplay({ ...settle, outcome: "succeeded" }),
	).toEqual({ error: expect.objectContaining({ code: "STALE_ATTEMPT" }) });
});

test("a competing reservation is fenced and settling frees the resource", async () => {
	const owner = store(orgId);
	const claim = async (workItemId: string) => {
		const result = await owner.pilotAttemptClaim({
			...lease,
			orgId,
			workItemId,
			now,
		});
		return (result as { ok: { fence: string } }).ok.fence;
	};
	const resources = [
		{ poolId: "pool", resourceKey: "device", quantity: 1, capacity: 1 },
	];
	const input = {
		orgId,
		now,
		expiresAt: "2026-12-01T12:30:00.000Z",
		resources,
	};
	const first = await claim("res-a");
	const second = await claim("res-b");
	expect(
		await owner.pilotResourceReserve({
			...input,
			workItemId: "res-a",
			fence: "old",
		}),
	).toMatchObject({ error: { code: "STALE_ATTEMPT" } });
	expect(
		await owner.pilotResourceReserve({
			...input,
			workItemId: "res-a",
			fence: first,
		}),
	).toEqual({ ok: { reserved: 1 } });
	expect(
		await owner.pilotResourceReserve({
			...input,
			workItemId: "res-b",
			fence: second,
		}),
	).toMatchObject({ error: { code: "NOT_READY" } });
	// The owner's own repeat is not a competitor.
	expect(
		await owner.pilotResourceReserve({
			...input,
			workItemId: "res-a",
			fence: first,
		}),
	).toEqual({ ok: { reserved: 1 } });
	await owner.pilotAttemptRelease({ orgId, workItemId: "res-a", fence: first });
	expect(
		await owner.pilotResourceReserve({
			...input,
			workItemId: "res-b",
			fence: second,
		}),
	).toEqual({ ok: { reserved: 1 } });
});

test("a heartbeat keeps the reservation counting past its first expiry", async () => {
	const owner = store(orgId);
	await seedAttempt("hb-res", "hb-res-attempt", "2026-12-01T12:05:00.000Z");
	const claimed = await owner.pilotAttemptClaim({
		...lease,
		orgId,
		workItemId: "hb-res",
		now,
	});
	if (!("ok" in claimed)) throw new Error("expected a claim");
	const resources = [
		{ poolId: "pool", resourceKey: "hb-device", quantity: 1, capacity: 1 },
	];
	await owner.pilotResourceReserve({
		orgId,
		workItemId: "hb-res",
		fence: claimed.ok.fence,
		resources,
		now,
		expiresAt: "2026-12-01T12:05:00.000Z",
	});
	await owner.pilotAttemptConfirm({
		orgId,
		workItemId: "hb-res",
		fence: claimed.ok.fence,
		attemptId: "hb-res-attempt",
		expiresAt: "2026-12-01T12:05:00.000Z",
	});
	await owner.pilotAttemptHeartbeat({
		orgId,
		workItemId: "hb-res",
		attemptId: "hb-res-attempt",
		executor: { type: "external_agent", id: lease.executorId },
		sessionId: lease.sessionId,
		externalSessionKey: lease.externalSessionKey,
		leaseTtlMs: 600_000,
		heartbeatAt: "2026-12-01T12:04:30.000Z",
	});
	const later = "2026-12-01T12:10:00.000Z";
	const rival = await owner.pilotAttemptClaim({
		...lease,
		orgId,
		workItemId: "hb-rival",
		now: later,
	});
	if (!("ok" in rival)) throw new Error("expected a claim");
	expect(
		await owner.pilotResourceReserve({
			orgId,
			workItemId: "hb-rival",
			fence: rival.ok.fence,
			resources,
			now: later,
			expiresAt: "2026-12-01T12:30:00.000Z",
		}),
	).toMatchObject({ error: { code: "NOT_READY" } });
});

test("session revocation outlives the store instance and ended sessions never reopen", async () => {
	const owner = store(orgId);
	const session = { orgId, principalId: "agent", sessionId: "revoked" };
	expect(await owner.pilotAgentSessionEntry(session)).toEqual({
		allowed: true,
		state: null,
	});
	await owner.pilotAgentSessionRevoke({ ...session, now });
	// Abort resets the object, as a restart does; storage stays.
	await runInDurableObject(owner, (_instance, state) => {
		state.abort("restart");
	}).catch(() => undefined);
	const fresh = store(orgId);
	expect(await fresh.pilotAgentSessionEntry(session)).toEqual({
		allowed: false,
		state: "revoked",
	});
	expect(
		await fresh.pilotAgentSessionRecord({ ...session, state: "active", now }),
	).toEqual({ ok: { state: "revoked" } });
	const other = { ...session, sessionId: "ended" };
	await fresh.pilotAgentSessionRecord({ ...other, state: "ended", now });
	expect(
		await fresh.pilotAgentSessionRecord({ ...other, state: "active", now }),
	).toEqual({ ok: { state: "ended" } });
});

async function createWorkRecordTables() {
	for (const table of [
		commitmentWakeOutbox,
		workItemRelations,
		workItemSources,
		projects,
	])
		for (const ddl of tableDdl(table, { foreignKeys: false }))
			await env.DB.prepare(ddl).run();
}

const noLinks = {
	relations: 0,
	sources: 0,
	blockedBy: [],
	visibleSources: [],
	denied: [],
};

test("Work identity, comments and wakes agree with the shared store across restore and replay", async () => {
	await createWorkRecordTables();
	const db = createDbQueryClient(env.DB);
	const later = "2026-12-01T12:05:00.000Z";
	await db.insert(workItems).values([
		{
			id: "record",
			orgId,
			title: "Pilot Work",
			disposition: "accepted",
			executorType: "external_agent",
			executorId: "lane",
			dispatchState: "ready",
			version: 2,
			createdAt: now,
		},
		{ id: "foreign", orgId: otherOrg, title: "Other", createdAt: now },
	]);
	await db.insert(workAdmissions).values({
		id: "admission-1",
		orgId,
		workItemId: "record",
		workItemVersion: 2,
		admissionSpecRevision: "spec",
		executorType: "external_agent",
		executorId: "lane",
		decision: "admitted",
		decidedAt: now,
		expiresAt: later,
		createdAt: now,
	});
	await db.insert(workItemComments).values([
		{
			id: "comment-1",
			orgId,
			workItemId: "record",
			authorType: "user",
			authorId: "owner",
			body: "First note",
			createdAt: now,
		},
		{
			id: "comment-2",
			orgId,
			workItemId: "record",
			authorType: "external_agent",
			authorId: "lane",
			body: "Progress",
			metadata: { decisionImpact: "progress" },
			createdAt: now,
		},
		{
			id: "comment-foreign",
			orgId: otherOrg,
			workItemId: "foreign",
			authorType: "user",
			body: "Not copied",
			createdAt: now,
		},
	]);
	await db.insert(workEvents).values({
		id: "event-accepted",
		orgId,
		workItemId: "record",
		eventType: "work.accepted",
		actorType: "user",
		actorId: "owner",
		occurredAt: now,
	});
	await db.insert(workInteractions).values({
		...interaction,
		id: "owner-update",
		workItemId: "record",
	});
	const wake = (sourceKind: string, sourceId: string, dueAt: string) => ({
		id: `${sourceKind}:${sourceId}:${dueAt}`,
		kind: "commitment_wake" as const,
		orgId,
		sourceKind: sourceKind as "work_item",
		sourceId,
		dueAt,
		nextSendAt: dueAt,
	});
	await db.insert(commitmentWakeOutbox).values([
		wake("work_item", "record", later),
		{ ...wake("work_event", "event-accepted", now), completedAt: now },
		wake("interaction", "owner-update", later),
		// Same prefix family, other Work Items and organizations: never copied.
		wake("work_item", "record-2", later),
		{ ...wake("work_item", "foreign", later), orgId: otherOrg },
	]);

	const owner = store(orgId);
	expect(
		await owner.pilotWorkRecordSync({ orgId, workItemId: "record" }),
	).toEqual({
		workItemId: "record",
		found: true,
		comments: 2,
		wakes: 3,
		...noLinks,
		mismatches: [],
	});
	const before = await owner.pilotWorkRecordExport({ orgId });
	expect(
		before.records.map((record) => [record.id, record.admission?.id]),
	).toEqual([["record", "admission-1"]]);

	// Route the Work elsewhere, admit it again, edit, remove and add comments,
	// and finish a wake in the shared store.
	await db
		.update(workItems)
		.set({ executorId: "other-lane", version: 3 })
		.where(eq(workItems.id, "record"));
	await db.insert(workAdmissions).values({
		id: "admission-2",
		orgId,
		workItemId: "record",
		workItemVersion: 3,
		admissionSpecRevision: "spec",
		executorType: "external_agent",
		executorId: "other-lane",
		decision: "admitted",
		decidedAt: later,
		expiresAt: later,
		createdAt: later,
	});
	await db
		.update(workItemComments)
		.set({ body: "First note, edited", metadata: { editedAt: later } })
		.where(eq(workItemComments.id, "comment-1"));
	await db.delete(workItemComments).where(eq(workItemComments.id, "comment-2"));
	await db.insert(workItemComments).values({
		id: "comment-3",
		orgId,
		workItemId: "record",
		authorType: "user",
		authorId: "owner",
		body: "Later note",
		createdAt: later,
	});
	await db
		.update(commitmentWakeOutbox)
		.set({ completedAt: later })
		.where(eq(commitmentWakeOutbox.id, `work_item:record:${later}`));

	const drift = await owner.pilotWorkRecordParity({
		orgId,
		workItemId: "record",
	});
	expect(
		drift.mismatches
			.map(({ kind, id, reason }) => `${kind}:${id}:${reason}`)
			.sort(),
	).toEqual(
		[
			"identity:record:changed",
			"comment:comment-1:changed",
			"comment:comment-3:missing",
			"comment:comment-2:extra",
			`wake:work_item:record:${later}:changed`,
		].sort(),
	);
	expect(
		(await owner.pilotWorkRecordSync({ orgId, workItemId: "record" }))
			.mismatches,
	).toEqual([]);
	const after = await owner.pilotWorkRecordExport({ orgId });
	expect(after.records[0]).toMatchObject({
		executorId: "other-lane",
		admission: { id: "admission-2", workItemVersion: 3 },
	});
	expect(
		after.comments.map((comment) => [comment.id, comment.removedAt !== null]),
	).toEqual([
		["comment-1", false],
		["comment-2", true],
		["comment-3", false],
	]);

	// Lose the copy, then restore it from the export.
	await runInDurableObject(owner, (_instance, state) => {
		state.storage.sql.exec(
			"DELETE FROM work_records; DELETE FROM work_record_comments; DELETE FROM work_record_wakes;",
		);
	});
	expect(
		(await owner.pilotWorkRecordParity({ orgId, workItemId: "record" }))
			.mismatches.length,
	).toBeGreaterThan(0);
	const restore = {
		orgId,
		restoreId: "restore-1",
		authorizedBy: "admin",
		snapshot: after,
	};
	expect(await owner.pilotWorkRecordRestore(restore)).toEqual({
		records: 1,
		comments: 3,
		wakes: 3,
		relations: 0,
		sources: 0,
		replayed: false,
	});
	expect(await owner.pilotWorkRecordRestore(restore)).toEqual({
		records: 1,
		comments: 3,
		wakes: 3,
		relations: 0,
		sources: 0,
		replayed: true,
	});
	expect(
		await owner.pilotWorkRecordParity({ orgId, workItemId: "record" }),
	).toMatchObject({ comments: 2, wakes: 3, mismatches: [] });
	expect(await owner.pilotWorkRecordExport({ orgId })).toEqual(after);

	// An older snapshot reopens no wake, brings back no removed comment and
	// keeps the newer routing and admission.
	expect(
		await owner.pilotWorkRecordRestore({
			...restore,
			restoreId: "restore-older",
			snapshot: before,
		}),
	).toEqual({
		records: 0,
		comments: 0,
		wakes: 0,
		relations: 0,
		sources: 0,
		replayed: false,
	});
	expect(await owner.pilotWorkRecordExport({ orgId })).toEqual(after);

	// A snapshot that moves an original ID is refused whole.
	const moved = {
		...after,
		records: [...after.records, { ...after.records[0]!, id: "record-2" }],
		comments: after.comments.map((comment) =>
			comment.id === "comment-1"
				? { ...comment, workItemId: "record-2" }
				: comment,
		),
	};
	expect(
		await owner.pilotWorkRecordRestore({
			...restore,
			restoreId: "restore-moved",
			snapshot: moved,
		}),
	).toEqual({
		refused: "Comment comment-1 belongs to another Work Item in this store",
	});
	expect(await owner.pilotWorkRecordExport({ orgId })).toEqual(after);
	expect(
		await owner.pilotWorkRecordRestore({
			...restore,
			restoreId: "restore-moved",
			snapshot: after,
		}),
	).toMatchObject({ replayed: false });
	expect(
		await owner.pilotWorkRecordRestore({
			...restore,
			restoreId: "restore-unauthorized",
			authorizedBy: "",
		}),
	).toEqual({ refused: "A restore needs the person who authorized it" });
	expect(
		await owner.pilotWorkRecordRestore({
			...restore,
			restoreId: "restore-foreign",
			snapshot: { ...after, orgId: otherOrg },
		}),
	).toEqual({ refused: "The snapshot belongs to another organization" });
});

test("blocker readiness, source visibility and cross-organization denial agree before and after restore", async () => {
	await createWorkRecordTables();
	const db = createDbQueryClient(env.DB);
	const later = "2026-12-01T12:05:00.000Z";
	const item = (id: string, owner = orgId) => ({
		id,
		orgId: owner,
		title: id,
		disposition: "accepted" as const,
		createdAt: now,
	});
	await db
		.insert(workItems)
		.values([
			item("dependent"),
			item("blocker"),
			{ ...item("finished"), disposition: "completed" as const },
			item("related"),
			item("foreign", otherOrg),
		]);
	await db.insert(projects).values([
		{ id: "project", orgId, key: "P", name: "Pilot", createdAt: now },
		{
			id: "project-foreign",
			orgId: otherOrg,
			key: "F",
			name: "Other",
			createdAt: now,
		},
	]);
	const relation = (
		id: string,
		fromWorkItemId: string,
		toWorkItemId: string,
		relationType: "blocks" | "references" = "blocks",
	) => ({
		id,
		orgId,
		fromWorkItemId,
		toWorkItemId,
		relationType,
		createdAt: now,
	});
	await db.insert(workItemRelations).values([
		relation("blocks-open", "blocker", "dependent"),
		relation("blocks-finished", "finished", "dependent"),
		relation("references", "dependent", "related", "references"),
		// A legacy row whose blocker lives in another organization.
		relation("blocks-foreign", "foreign", "dependent"),
	]);
	const source = (
		id: string,
		extra: Partial<typeof workItemSources.$inferInsert> = {},
	) => ({
		id,
		orgId,
		workItemId: "dependent",
		provider: "notion",
		externalId: id,
		kind: "page" as const,
		createdAt: now,
		...extra,
	});
	await db
		.insert(workItemSources)
		.values([
			source("source-live", { projectId: "project", title: "Brief" }),
			source("source-gone", { state: "tombstoned", tombstonedAt: now }),
			source("source-foreign-project", { projectId: "project-foreign" }),
			{ ...source("source-other-org"), orgId: otherOrg },
		]);
	// The shared store refuses a new cross-organization link outright.
	await expect(
		addWorkItemRelation(db, relation("new-foreign", "foreign", "dependent")),
	).rejects.toThrow("Both relation endpoints must exist in the organization");

	// The shared store's own readiness query, which the copy must match.
	const sharedBlockers = async () =>
		(await listActiveWorkItemBlockers(db, orgId, ["dependent"])).map(
			(row) => row.id,
		);
	const owner = store(orgId);
	const denied = [
		{ kind: "relation", id: "blocks-foreign" },
		{ kind: "source", id: "source-foreign-project" },
	];
	expect(
		await owner.pilotWorkRecordSync({ orgId, workItemId: "dependent" }),
	).toEqual({
		workItemId: "dependent",
		found: true,
		comments: 0,
		wakes: 0,
		relations: 3,
		sources: 2,
		blockedBy: ["blocker"],
		visibleSources: ["source-live"],
		denied,
		mismatches: [],
	});
	expect(await sharedBlockers()).toEqual(["blocker"]);
	const first = await owner.pilotWorkRecordExport({ orgId });

	// The blocker finishes, the related Work now blocks instead of being
	// referenced, and one source is tombstoned while another is attached.
	// Parity sees each change before the copy follows.
	await db
		.update(workItems)
		.set({ disposition: "completed" })
		.where(eq(workItems.id, "blocker"));
	await db
		.delete(workItemRelations)
		.where(eq(workItemRelations.id, "references"));
	await db
		.insert(workItemRelations)
		.values(relation("blocks-new", "related", "dependent"));
	await db
		.update(workItemSources)
		.set({ state: "tombstoned", tombstonedAt: later, updatedAt: later })
		.where(eq(workItemSources.id, "source-live"));
	await db.insert(workItemSources).values(source("source-new"));
	const drift = await owner.pilotWorkRecordParity({
		orgId,
		workItemId: "dependent",
	});
	expect(drift).toMatchObject({
		blockedBy: ["blocker"],
		visibleSources: ["source-live"],
	});
	expect(
		drift.mismatches.map(({ kind, id, reason }) => `${kind}:${id}:${reason}`),
	).toEqual([
		"relation:blocks-new:missing",
		"relation:blocks-open:changed",
		"relation:references:extra",
		"source:source-live:changed",
		"source:source-new:missing",
		"readiness:dependent:changed",
		"visibility:dependent:changed",
	]);
	// The blocker's own change brings the shared edge level for its dependent.
	await owner.pilotWorkRecordSync({ orgId, workItemId: "blocker" });
	expect(
		(await owner.pilotWorkRecordParity({ orgId, workItemId: "dependent" }))
			.blockedBy,
	).toEqual([]);
	const synced = await owner.pilotWorkRecordSync({
		orgId,
		workItemId: "dependent",
	});
	expect(synced).toMatchObject({
		relations: 3,
		sources: 3,
		blockedBy: ["related"],
		visibleSources: ["source-new"],
		denied,
		mismatches: [],
	});
	expect(await sharedBlockers()).toEqual(["related"]);
	const before = await owner.pilotWorkRecordExport({ orgId });

	// Lose the copy, then restore it from the export.
	await runInDurableObject(owner, (_instance, state) => {
		state.storage.sql.exec(
			"DELETE FROM work_records; DELETE FROM work_record_relations; DELETE FROM work_record_sources;",
		);
	});
	const lost = (
		await owner.pilotWorkRecordParity({ orgId, workItemId: "dependent" })
	).mismatches;
	expect(lost).toContainEqual({
		kind: "readiness",
		id: "dependent",
		reason: "changed",
	});
	expect(lost).toContainEqual({
		kind: "visibility",
		id: "dependent",
		reason: "changed",
	});
	const restore = {
		orgId,
		restoreId: "restore-links",
		authorizedBy: "admin",
		snapshot: before,
	};
	expect(await owner.pilotWorkRecordRestore(restore)).toEqual({
		records: 2,
		comments: 0,
		wakes: 0,
		relations: 4,
		sources: 3,
		replayed: false,
	});
	expect(await owner.pilotWorkRecordRestore(restore)).toMatchObject({
		replayed: true,
	});
	expect(
		await owner.pilotWorkRecordParity({ orgId, workItemId: "dependent" }),
	).toEqual(synced);
	expect(await owner.pilotWorkRecordExport({ orgId })).toEqual(before);

	// The first snapshot brings back no removed reference, restores no
	// tombstoned source and re-blocks nothing.
	expect(
		await owner.pilotWorkRecordRestore({
			...restore,
			restoreId: "restore-first",
			snapshot: first,
		}),
	).toEqual({
		records: 0,
		comments: 0,
		wakes: 0,
		relations: 0,
		sources: 0,
		replayed: false,
	});
	expect(await owner.pilotWorkRecordExport({ orgId })).toEqual(before);

	// A snapshot that links another organization is refused whole, whatever
	// organization it claims, and the copy keeps what it had.
	const blockers = before.relations.find((row) => row.id === "blocks-open")!;
	const refusals: [typeof before, string][] = [
		[
			{
				...before,
				relations: [
					...before.relations,
					{ ...blockers, id: "blocks-foreign", fromWorkItemId: "foreign" },
				],
			},
			"Relation blocks-foreign links a Work Item outside this organization",
		],
		[
			{
				...before,
				sources: before.sources.map((row) =>
					row.id === "source-live"
						? { ...row, projectId: "project-foreign" }
						: row,
				),
			},
			"Source source-live links a project outside this organization",
		],
	];
	for (const [snapshot, refused] of refusals)
		expect(
			await owner.pilotWorkRecordRestore({
				...restore,
				restoreId: `refused-${refused}`,
				snapshot,
			}),
		).toEqual({ refused });
	expect(await owner.pilotWorkRecordExport({ orgId })).toEqual(before);
	expect(
		await owner.pilotWorkRecordSync({ orgId, workItemId: "dependent" }),
	).toEqual(synced);
});
