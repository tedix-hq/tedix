import { env, runInDurableObject } from "cloudflare:test";
import type { WorkInteraction } from "@tedix/db/schema/work-factory";
import { durableObjectStubByName } from "@tedix/worker-kit/durable-objects";
import { expect, test } from "vite-plus/test";
import type { OrganizationInteractionStore } from "../src/organization-interaction-store";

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
	"readInteraction" | "listInteractionIndex" | "restoreInteraction" | "respond"
>;
type StoreStub = {
	[Method in keyof StoreMethods]: (
		...args: Parameters<StoreMethods[Method]>
	) => Promise<ReturnType<StoreMethods[Method]>>;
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
