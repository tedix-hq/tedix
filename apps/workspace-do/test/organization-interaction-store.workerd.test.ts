import { env, runInDurableObject } from "cloudflare:test";
import type { WorkInteraction } from "@tedix/db/schema/work-factory";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { expect, test } from "vite-plus/test";
import type { OrganizationInteractionStore } from "../src/organization-interaction-store";
import { createDbQueryClient } from "@tedix/db/query-client";
import { tableDdl } from "@tedix/db/test/schema-ddl";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { tedis } from "@tedix/db/schema/tedis";
import { workItems } from "@tedix/db/schema/work-items";
import {
	externalAgentPrincipals,
	externalAgentSessions,
} from "@tedix/db/schema/external-agent-identity";
import {
	workInteractions,
	workInteractionResponses,
	workInteractionDeliveries,
	workInteractionReplyDrafts,
} from "@tedix/db/schema/work-factory";
import {
	readWorkInteractionSnapshot,
	cancelWorkInteraction,
	respondPlainCoordinationUpdate,
} from "@tedix/db/queries/work-items/interactions";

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
	| "listInteractionIndex"
	| "restoreInteraction"
	| "respond"
	| "pilotRead"
	| "pilotRespond"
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

function present<T>(value: T | null | { outOfScope: true }): T {
	if (value === null || (value as { outOfScope?: boolean }).outOfScope)
		throw new Error("Expected an in-scope pilot result");
	return value as T;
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
	await expectRefused(
		owner,
		(object) => object.restoreInteraction(orgId, seed),
		"overwrite",
	);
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

test("adopts shared history, mirrors the local CAS, recovers interrupted mirrors and reconciles cancellation", async () => {
	for (const table of [
		workItems,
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
	const guards = JSON.parse(
		(env as unknown as { INTERACTION_TEST_TRIGGERS: string })
			.INTERACTION_TEST_TRIGGERS,
	) as string[];
	for (const guard of guards) await env.DB.prepare(guard).run();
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
	await db.insert(workInteractions).values([
		{ ...interaction, id: "live-request", projectId: null },
		{ ...interaction, id: "cancel-race", projectId: null },
		{ ...interaction, id: "closing", projectId: null },
	]);
	const owner = store(orgId);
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
		owner.pilotRespond(orgId, input).then(present),
		owner.pilotRespond(orgId, input).then(present),
	]);
	expect([saved.replayed, replay.replayed].sort()).toEqual([false, true]);
	expect(saved.response).toEqual(replay.response);
	expect(await owner.pilotRead(orgId, input.interactionId)).toEqual(
		await readWorkInteractionSnapshot(db, orgId, input.interactionId),
	);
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
	const recovered = present(await owner.pilotRead(orgId, input.interactionId));
	expect(recovered.interaction.version).toBe(3);
	expect(recovered.children.map((child) => child.response.id)).toEqual([
		"live-response",
		"pending",
	]);
	expect(recovered).toEqual(
		await readWorkInteractionSnapshot(db, orgId, input.interactionId),
	);
	await cancelWorkInteraction(db, {
		orgId,
		interactionId: input.interactionId,
		expectedVersion: 3,
		actor: { type: "user", id: "respondent" },
		now,
	});
	expect(
		present(await owner.pilotRead(orgId, input.interactionId)).interaction,
	).toMatchObject({
		status: "cancelled",
		version: 4,
	});

	// A shared cancellation wins before the pending local response is mirrored.
	await owner.pilotRead(orgId, "cancel-race");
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
	expect(await owner.pilotRead(orgId, "cancel-race")).toMatchObject({
		interaction: { status: "cancelled", version: 2 },
		children: [],
	});
	const closing = {
		...input,
		id: "closed-response",
		interactionId: "closing",
		resolvesRequest: true,
	};
	const closed = present(await owner.pilotRespond(orgId, closing));
	expect(closed.request).toMatchObject({ status: "resolved", version: 2 });
	expect(present(await owner.pilotRespond(orgId, closing)).response).toEqual(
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
	expect(
		present(await owner.pilotRead(orgId, "closing")).children[0]?.response,
	).toEqual(closed.response);
	await runInDurableObject(store(otherOrg), async (instance) => {
		await expect(
			(instance as unknown as StoreMethods).pilotRead(orgId, "live-request"),
		).rejects.toThrow("organization mismatch");
	});

	// A history that outgrows the pilot bound stays readable and writable on
	// the shared store, with the same response-ID replay.
	await env.DB.prepare("UPDATE organization_members SET status='active'").run();
	await db
		.insert(workInteractions)
		.values({ ...interaction, id: "long", projectId: null });
	const update = (version: number) => ({
		...input,
		id: `long-${version}`,
		interactionId: "long",
		expectedVersion: version,
	});
	for (let version = 1; version < 100; version++)
		await respondPlainCoordinationUpdate(db, orgId, update(version));
	expect(present(await owner.pilotRespond(orgId, update(100))).replayed).toBe(
		false,
	);
	expect(present(await owner.pilotRead(orgId, "long")).children).toHaveLength(
		100,
	);
	await expect(owner.pilotRespond(orgId, update(101))).resolves.toEqual({
		outOfScope: true,
	});
	const overflow = await respondPlainCoordinationUpdate(db, orgId, update(101));
	expect(overflow.replayed).toBe(false);
	await expect(
		respondPlainCoordinationUpdate(db, orgId, {
			...update(101),
			now: "2026-12-01T12:05:00.000Z",
		}),
	).resolves.toEqual({ response: overflow.response, replayed: true });
	await expect(owner.pilotRead(orgId, "long")).resolves.toBeNull();
	await expect(owner.readInteraction(orgId, "long")).resolves.toBeNull();
	await expect(owner.pilotRespond(orgId, update(101))).resolves.toEqual({
		outOfScope: true,
	});
});
