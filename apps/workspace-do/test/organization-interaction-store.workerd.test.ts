import { env, runInDurableObject } from "cloudflare:test";
import type { DurableObject } from "cloudflare:workers";
import type { WorkInteraction } from "@tedix/db/schema/work-interactions";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { expect, test } from "vite-plus/test";
import type { OrganizationInteractionStore } from "../src/organization-interaction-store";
import {
	organizationMembers,
	workAttempts,
	workInteractions,
	workItems,
	externalAgentPrincipals,
	externalAgentSessions,
} from "@tedix/db/schema-pg/core";
import { sql } from "drizzle-orm";
import { cancelWorkInteraction } from "@tedix/db/queries/work-items/interaction-transitions";
import { listWorkInteractionResponses } from "@tedix/db/queries/work-items/interaction-response-reads";
import { respondToWorkInteraction } from "@tedix/db/queries/work-items/interaction-responses";
import { listWorkInteractionDeliveries } from "@tedix/db/queries/work-items/interaction-deliveries";
import { coreSql, fixtureSql } from "./storage-fence-setup";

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

type StoreMethods = OrganizationInteractionStore;
type StoreStub = {
	[
		Method in Exclude<keyof StoreMethods, keyof DurableObject>
	]: StoreMethods[Method] extends (...args: infer Args) => infer Result
		? (...args: Args) => Promise<Awaited<Result>>
		: never;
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

async function addMember(userId: string) {
	await coreSql.seed.insert(organizationMembers).values({
		id: `${userId}-membership`,
		organizationId: orgId,
		userId,
		descopeUserId: `${userId}-sub`,
		email: `${userId}@example.test`,
		role: "member",
		status: "active",
	});
}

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

test("a store that still holds a removed trial's tables drops them when it starts", async () => {
	const org = "leftover-tables";
	const owner = store(org);
	const leftovers = () =>
		runInDurableObject(owner, (_instance, state) =>
			state.storage.sql
				.exec(
					"SELECT name FROM sqlite_master WHERE name LIKE 'dispatch_shadow%'",
				)
				.toArray(),
		);
	await runInDurableObject(owner, (_instance, state) => {
		state.storage.sql.exec(
			"CREATE TABLE dispatch_shadow_due (kind TEXT, due_at TEXT); CREATE INDEX dispatch_shadow_due_time ON dispatch_shadow_due (due_at); CREATE TABLE dispatch_shadow_pool (id TEXT PRIMARY KEY)",
		);
	});
	expect(await leftovers()).toHaveLength(3);
	expect(await owner.readInteraction(org, "none")).toBeNull();
	expect(await leftovers()).toEqual([]);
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
		"not a coordination request for this responder",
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
			delivery: expect.objectContaining({ responseId: input.id, orgId }),
		},
	]);
	await expectRefused(
		owner,
		(object) => object.respond(orgId, { ...input, body: "Different answer" }),
		"already used",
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
});

test("serves shared history of any length, mirrors the local CAS with its receipt, and restores a lost copy", async () => {
	const db = coreSql.db;
	await addMember("respondent");
	await coreSql.seed.insert(workInteractions).values(
		["live-request", "cancel-race", "faulty", "long"].map((id) => ({
			...interaction,
			id,
			projectId: null,
		})),
	);
	const owner = store(orgId);
	const shared = async (interactionId: string) => ({
		responses: await listWorkInteractionResponses(db, {
			orgId,
			interactionId,
			limit: 1000,
		}),
		deliveries: await listWorkInteractionDeliveries(db, {
			orgId,
			interactionId,
		}),
	});
	const input = {
		id: "live-response",
		interactionId: "live-request",
		expectedVersion: 1,
		responderId: "respondent",
		body: "Ready",
		resolvesRequest: false,
		now,
	};
	const live = await owner.pilotRespond(orgId, input);
	expect(await shared(input.interactionId)).toMatchObject({
		responses: [live.response],
		deliveries: [{ responseId: input.id }],
	});

	const leavePending = (response: typeof input) =>
		runInDurableObject(owner, (instance, state) => {
			(instance as unknown as StoreMethods).respond(orgId, response);
			state.storage.sql.exec(
				"INSERT INTO pending_mirrors VALUES (?, ?)",
				response.interactionId,
				response.id,
			);
		});

	// Crash after local commit, before publication. The next read finishes the mirror.
	await leavePending({ ...input, id: "pending", expectedVersion: 2 });
	const recovered = await owner.pilotRead(orgId, input.interactionId, all);
	expect(recovered.interaction.version).toBe(3);
	expect(recovered.responses.map((row) => row.id).sort()).toEqual([
		"live-response",
		"pending",
	]);
	const published = await shared(input.interactionId);
	// Only the shared rows carry their insertion sequence.
	expect(published.responses).toEqual(
		recovered.responses.map((row) => expect.objectContaining(row)),
	);
	expect(
		published.deliveries.map(({ responseId }) => responseId).sort(),
	).toEqual(["live-response", "pending"]);
	expect(recovered.deliveries).toHaveLength(2);
	expect(recovered.deliveries).toEqual(
		expect.arrayContaining(published.deliveries),
	);

	// A shared cancellation wins before the pending local response is mirrored.
	await owner.pilotRead(orgId, "cancel-race", all);
	await leavePending({ ...input, id: "loser", interactionId: "cancel-race" });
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

	// A failed receipt write rolls the response back; an exact retry succeeds.
	await coreSql.db.batch([
		coreSql.db.run(
			sql`CREATE FUNCTION receipt_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'receipt fault'; END $$`,
		),
		coreSql.db.run(
			sql`CREATE TRIGGER receipt_fault BEFORE INSERT ON work_interaction_deliveries FOR EACH ROW EXECUTE FUNCTION receipt_fault()`,
		),
	]);
	const faulty = { ...input, id: "faulty-response", interactionId: "faulty" };
	await runInDurableObject(owner, async (instance) => {
		await expect(
			(instance as unknown as StoreMethods).pilotRespond(orgId, faulty),
		).rejects.toThrow();
	});
	expect(await shared("faulty")).toEqual({ responses: [], deliveries: [] });
	await fixtureSql("DROP FUNCTION receipt_fault CASCADE").run();
	const fixed = await owner.pilotRespond(orgId, faulty);
	expect(fixed.request.version).toBe(2);
	expect(await shared("faulty")).toMatchObject({
		responses: [fixed.response],
		deliveries: [{ responseId: faulty.id }],
	});
	// A response saved before receipts shared its batch gets one on retry.
	await fixtureSql(
		"DELETE FROM work_interaction_deliveries WHERE response_id = ?",
		faulty.id,
	).run();
	expect((await owner.pilotRespond(orgId, faulty)).replayed).toBe(true);
	expect((await shared("faulty")).deliveries).toHaveLength(1);

	// History past one adoption page stays readable page by page.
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
	const cursor = first.responses[99]!;
	const longShared = await shared("long");

	// A lost copy is restored from the shared store on the next call.
	await runInDurableObject(owner, (_instance, state) => {
		state.storage.sql.exec("DELETE FROM responses");
		state.storage.sql.exec("DELETE FROM interactions");
	});
	const restoredPage = await owner.pilotRead(orgId, "long", {
		limit: 201,
		after: { at: cursor.respondedAt, id: cursor.id },
	});
	expect(restoredPage.responses).toEqual(longShared.responses.slice(100));
	const restored = await owner.readInteraction(orgId, "long");
	expect(restored?.children).toHaveLength(total);
	expect(restored?.children.every((child) => child.delivery !== null)).toBe(
		true,
	);

	await runInDurableObject(store(otherOrg), async (instance) => {
		await expect(
			(instance as unknown as StoreMethods).pilotRead(
				orgId,
				"live-request",
				all,
			),
		).rejects.toThrow("organization mismatch");
	});
});

const lease = {
	executorType: "external_agent",
	executorId: "agent",
	sessionId: "session",
	externalSessionKey: "codex:one",
} as const;
const leaseEnd = "2026-12-01T12:05:00.000Z";
const stale = { error: expect.objectContaining({ code: "STALE_ATTEMPT" }) };
const notReady = { error: expect.objectContaining({ code: "NOT_READY" }) };

/** Attempt writes check that their holder's session is active. */
async function seedExecutor() {
	const db = coreSql.seed;
	await db
		.insert(externalAgentPrincipals)
		.values({
			id: lease.executorId,
			organizationId: orgId,
			key: lease.executorId,
			displayName: "Agent",
			credentialBindingType: "owner_user",
			credentialBindingId: "owner",
			createdByType: "user",
			createdById: "owner",
		})
		.onConflictDoNothing();
	await db
		.insert(externalAgentSessions)
		.values({
			id: lease.sessionId,
			organizationId: orgId,
			principalId: lease.executorId,
			externalSessionKey: lease.externalSessionKey,
			harness: "codex",
			harnessVersion: "1",
			modelProvider: "fixture",
			modelId: "fixture",
			modelVersion: "1",
			identitySource: "explicit",
			startedAt: now,
			lastSeenAt: now,
		})
		.onConflictDoNothing();
}

async function seedAttempt(id: string, attemptId: string) {
	await seedExecutor();
	const db = coreSql.db;
	await coreSql.seed.insert(workItems).values({
		id,
		orgId,
		title: id,
		admissionSpecRevision: "seed",
		version: 1,
		createdAt: now,
	});
	await coreSql.seed.insert(workAttempts).values({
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
		expiresAt: leaseEnd,
		version: 1,
		metadata: {},
	});
}

async function claim(owner: StoreStub, workItemId: string, at = now) {
	const claimed = await owner.pilotAttemptClaim({
		...lease,
		orgId,
		workItemId,
		now: at,
	});
	if (!("ok" in claimed)) throw new Error("expected a claim");
	return claimed.ok.fence;
}

test("parallel claims yield one fence, stale callers fail, and an expired lease can be taken", async () => {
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
	const { fence } = (winners[0] as { ok: { fence: string } }).ok;

	await seedAttempt("claimed", "attempt");
	const confirm = {
		orgId,
		workItemId: "claimed",
		fence,
		attemptId: "attempt",
		expiresAt: leaseEnd,
	};
	expect(await owner.pilotAttemptConfirm({ ...confirm, fence: "old" })).toEqual(
		stale,
	);
	expect(await owner.pilotAttemptConfirm(confirm)).toEqual({
		ok: { confirmed: true },
	});

	// A confirmed lease refuses a new claim until its expiry.
	expect(
		await owner.pilotAttemptClaim({
			...lease,
			orgId,
			workItemId: "claimed",
			now: "2026-12-01T12:02:00.000Z",
		}),
	).toEqual(notReady);

	// After expiry another caller takes the slot.
	await claim(owner, "claimed", "2026-12-01T12:06:00.000Z");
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
