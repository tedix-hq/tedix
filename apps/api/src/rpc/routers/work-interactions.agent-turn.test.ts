import { createRouterClient } from "@orpc/server";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { workInteractionsContractRouter } from "./work-interactions";

const mocks = vi.hoisted(() => ({
	actor: vi.fn(),
	work: vi.fn(),
	create: vi.fn(),
	gate: vi.fn(),
	internalRoute: vi.fn(),
	delegate: vi.fn(),
}));
vi.mock("./work-items-principal", async (original) => ({
	...(await original<typeof import("./work-items-principal")>()),
	verifiedActiveWorkActor: mocks.actor,
}));
vi.mock("@tedix/db/queries/work-items/work-item-reads", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/work-items/work-item-reads")
	>()),
	getWorkItemById: mocks.work,
}));
vi.mock(
	"@tedix/db/queries/work-items/interaction-creation",
	async (original) => ({
		...(await original<
			typeof import("@tedix/db/queries/work-items/interaction-creation")
		>()),
		createWorkInteraction: mocks.create,
	}),
);
vi.mock("@tedix/db/queries/work-items/approval-actors", async (original) => ({
	...(await original<
		typeof import("@tedix/db/queries/work-items/approval-actors")
	>()),
	preferredVerificationDelegate: mocks.delegate,
}));
vi.mock("../../services/deck-create-gate", () => ({
	deckCreateGate: mocks.gate,
}));
vi.mock("../../services/deck-curation-trigger", () => ({
	queueDeckCuration: vi.fn(),
}));
vi.mock("../../services/internal-decision-routing", () => ({
	internalDecisionRouting: mocks.internalRoute,
}));

const orgId = "11111111-1111-4111-8111-111111111111";
const workItemId = "22222222-2222-4222-8222-222222222222";
const agent = {
	type: "external_agent",
	id: "fictional-agent",
	sessionId: "fictional-session",
	externalSessionKey: "codex:fictional-session",
};
const owner = { type: "user", id: "fictional-person" } as const;
const steward = {
	id: workItemId,
	stewardType: "tedi",
	stewardId: "fictional-steward",
};
const client = createRouterClient(workInteractionsContractRouter, {
	context: {
		authType: "service-binding",
		tediScopes: ["mcp:messaging.write"],
		db: {},
		env: {},
		headers: new Headers({ "x-service-binding": "true" }),
		organizationId: orgId,
		url: new URL("https://api.example.test/rpc"),
	} as BaseContext,
});
const input = {
	workItemId,
	kind: "question" as const,
	subject: "session · codex waiting: Approve extending the test scope?",
	prompt:
		"Approve extending the test scope? The earlier money task is complete.",
	requestedFrom: owner,
	metadata: {
		schema: "tedix.decision-capture.v1",
		source: "agent-turn-end",
		triage: { status: "ok" },
	},
};
const repair = {
	...input,
	subject: "Clean up the tests?",
	prompt: "Inspect the failed test and repair the fixture.",
	reason: "Tests need repair.",
};
const ownerOnlySubject = "Bookkeeping: answer the tax questions";

beforeEach(() => {
	vi.resetAllMocks();
	mocks.actor.mockResolvedValue(agent);
	mocks.internalRoute.mockResolvedValue(null);
	mocks.work.mockResolvedValue({ stewardType: null, stewardId: null });
	mocks.gate.mockResolvedValue(null);
	mocks.create.mockImplementation(async (_db, p) => ({
		...p,
		workItemId: p.workItemId ?? null,
		caseId: p.caseId ?? null,
		projectId: p.projectId ?? null,
		creatorType: p.creator.type,
		creatorId: p.creator.id,
		creatorSessionId: p.creator.sessionId ?? null,
		expiresAt: p.expiresAt ?? null,
		resolvedAt: null,
		status: "open",
		version: 1,
		createdAt: p.now,
	}));
});

it("keeps an ordinary capture with its authenticated agent even with a human steward", async () => {
	mocks.work.mockResolvedValue({
		stewardType: "user",
		stewardId: owner.id,
	});
	await expect(client.create(input)).resolves.toMatchObject({
		requestedFromType: agent.type,
		requestedFromId: agent.id,
		creatorId: agent.id,
		creatorSessionId: agent.sessionId,
	});
	expect(mocks.work).toHaveBeenCalledWith({}, workItemId, orgId);
});

it("supports project-only captures without looking up unrelated Work", async () => {
	const projectId = "33333333-3333-4333-8333-333333333333";
	await expect(
		client.create({ ...input, workItemId: undefined, projectId }),
	).resolves.toMatchObject({ projectId, requestedFromId: agent.id });
	expect(mocks.work).not.toHaveBeenCalled();
});

it("keeps an owner-only capture with the owner even when autonomy routing is available", async () => {
	mocks.work.mockResolvedValue(steward);
	mocks.internalRoute.mockResolvedValue({ classId: "internal.code.push" });
	await expect(
		client.create({ ...input, subject: ownerOnlySubject }),
	).resolves.toMatchObject({
		requestedFromType: owner.type,
		requestedFromId: owner.id,
	});
	expect(mocks.gate).toHaveBeenCalled();
});

it("routes an owner-login capture to the Work's tedi steward", async () => {
	mocks.actor.mockResolvedValue(owner);
	mocks.work.mockResolvedValue(steward);
	await expect(client.create(input)).resolves.toMatchObject({
		requestedFromType: "tedi",
		requestedFromId: steward.stewardId,
	});
});

it("rejects an owner-login agent decision when no agent recipient exists", async () => {
	mocks.actor.mockResolvedValue(owner);
	await expect(client.create(input)).rejects.toMatchObject({
		code: "UNPROCESSABLE_CONTENT",
	});
	expect(mocks.create).not.toHaveBeenCalled();
});

it("keeps owner-only captures under owner login with the person", async () => {
	mocks.actor.mockResolvedValue(owner);
	await expect(
		client.create({ ...input, subject: ownerOnlySubject }),
	).resolves.toMatchObject({
		requestedFromType: owner.type,
		requestedFromId: owner.id,
	});
});

it("keeps an unclassified capture with its agent even when Work has a steward", async () => {
	mocks.work.mockResolvedValue(steward);
	await expect(
		client.create({
			...input,
			metadata: { ...input.metadata, triage: { status: "unavailable" } },
		}),
	).resolves.toMatchObject({
		requestedFromType: agent.type,
		requestedFromId: agent.id,
	});
});

it("routes routine repair with a bounded deadline and verified recipient evidence", async () => {
	mocks.work.mockResolvedValue(steward);
	const created = await client.create({
		...repair,
		metadata: { blockerRouting: { ownerId: "forged-owner" } },
	});
	expect(created).toMatchObject({
		requestedFromType: "tedi",
		requestedFromId: steward.stewardId,
		metadata: {
			blockerRouting: {
				ownerId: steward.stewardId,
				evidenceRef: `/work/items/${workItemId}`,
			},
		},
	});
	const delay =
		Date.parse(created.dueAt ?? "") - Date.parse(created.requestedAt);
	expect(delay).toBeGreaterThan(0);
	expect(delay).toBeLessThanOrEqual(86_400_000);
	expect(mocks.gate).not.toHaveBeenCalled();
});

it("caps a captured repair's deadline at the caller's earlier expiry", async () => {
	mocks.work.mockResolvedValue(steward);
	const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
	await expect(client.create({ ...repair, expiresAt })).resolves.toMatchObject({
		requestedFromId: steward.stewardId,
		dueAt: expiresAt,
		expiresAt,
	});
});

it("leaves a fact check with the asking agent when Work has no machine owner", async () => {
	await expect(
		client.create({
			...input,
			subject: "Is the figure in slide 2 current?",
			prompt: "Read slide 2 and compare its figure with the source sheet.",
			reason: "The release notes depend on the published figure.",
			metadata: { attention: { kind: "fact_check" } },
		}),
	).resolves.toMatchObject({
		requestedFromType: agent.type,
		requestedFromId: agent.id,
	});
});

it("keeps a real human action with its reason, exact instruction and Work evidence", async () => {
	mocks.work.mockResolvedValue(steward);
	const prompt =
		"Open https://provider.example.test/settings and click Connect; review the requested access.";
	const reason = "The provider requires your presence and consent.";
	const evidenceRefs = [`/work/items/${workItemId}`];
	await expect(
		client.create({
			...input,
			subject: "Complete sign-in and consent",
			prompt,
			reason,
			metadata: { evidenceRefs },
		}),
	).resolves.toMatchObject({
		requestedFromType: owner.type,
		requestedFromId: owner.id,
		prompt,
		metadata: { reason, evidenceRefs },
	});
});

it("prefers the configured lead over the steward for an engineering capture", async () => {
	mocks.work.mockResolvedValue(steward);
	mocks.delegate.mockResolvedValue({ type: "external_agent", id: "lead" });
	await expect(client.create(input)).resolves.toMatchObject({
		requestedFromType: "external_agent",
		requestedFromId: "lead",
	});
});

it("keeps the owner's decision when only the linked Work names the approval", async () => {
	mocks.work.mockResolvedValue({
		...steward,
		description: "With Avery's approval, clear the stored labels.",
	});
	mocks.delegate.mockResolvedValue({ type: "external_agent", id: "lead" });
	const result = await client.create({
		...repair,
		subject: "Proceed with the next step?",
		prompt: "Ready to continue.",
	});
	expect(result).toMatchObject({
		requestedFromType: "user",
		requestedFromId: owner.id,
	});
	expect(mocks.gate).toHaveBeenCalled();
});
