import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { call } from "@orpc/server";
import type { DecisionEnvelope } from "@tedix/api-contract/schemas/os-decision-deck";
import { getDecisionLearningConfig } from "@tedix/db/queries/decision-learning-config";
import {
	getWorkItemById,
	getWorkItemBySourceIntentId,
} from "@tedix/db/queries/work-items/work-item-reads";
import type { BaseContext } from "../rpc/orpc";
import { readOrgDispatchPolicyLayer } from "../rpc/routers/kernel/tedi-delegation-policy";
import { verifiedActiveWorkActor } from "../rpc/routers/work-items-principal";
import { executeInternalDecisionTask } from "./internal-decision-task";

vi.mock("@orpc/server", async (original) => ({
	...(await original<typeof import("@orpc/server")>()),
	call: vi.fn(),
}));
vi.mock("@tedix/db/queries/decision-learning-config", () => ({
	getDecisionLearningConfig: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/work-item-reads", () => ({
	getWorkItemById: vi.fn(),
	getWorkItemBySourceIntentId: vi.fn(),
}));
vi.mock("../rpc/routers/kernel/tedi-delegation-policy", () => ({
	readOrgDispatchPolicyLayer: vi.fn(),
}));
vi.mock("../rpc/routers/work-items-principal", () => ({
	verifiedActiveWorkActor: vi.fn(),
}));
vi.mock("../rpc/routers/work-items/work-item-create", () => ({
	createProcedure: { canonical: true },
}));

const sourceId = "00000000-0000-4000-8000-000000000001";
const effect = {
	kind: "create_owner_task" as const,
	workItemId: sourceId,
	title: "Prepare a follow-up",
	description: "Draft a follow-up for the owner to review before sending.",
};
const context = { organizationId: "org-fictional", db: {} } as BaseContext;
const decisionDeck = {
	version: 1,
	kind: "proposal",
	classId: "crm.followup",
	proposal: "Create a follow-up task?",
	whyNow: "The project needs a draft",
	recommendation: "Prepare the task",
	reversibility: "two_way",
	blastRadius: "Internal Work only",
	confidence: 0.9,
	costOfWaiting: "Draft delayed",
	reasoning: "The owner can review the draft before sending",
	options: [
		{
			id: "yes",
			label: "Create",
			intent: "approve",
			consequence: "Creates internal Work",
			cost: "None",
			effect,
		},
		{
			id: "later",
			label: "Later",
			intent: "later",
			consequence: "Wait",
			cost: "Delay",
		},
	],
};
const request = {
	id: "request-1",
	orgId: "org-fictional",
	targetId: "user-fictional",
	workItemId: sourceId,
	creatorType: "tedi",
	creatorId: "tedi-fictional",
};
const task = {
	id: "task-1",
	disposition: "proposed",
	parentWorkItemId: sourceId,
	accountableOwnerType: "user",
	accountableOwnerId: request.targetId,
	title: effect.title,
	description: effect.description,
	metadata: {
		source: "decision-owner-task",
		requestId: request.id,
		sendingReservedForOwner: true,
	},
} as NonNullable<Awaited<ReturnType<typeof getWorkItemBySourceIntentId>>>;

function run(
	overrides: Partial<Parameters<typeof executeInternalDecisionTask>[1]> = {},
	taskEffect = effect,
) {
	return executeInternalDecisionTask(
		context,
		{
			...request,
			...overrides,
			metadata: { decisionDeck, ...overrides.metadata },
		},
		taskEffect,
	);
}

function withDeck(change: Partial<DecisionEnvelope>) {
	return { metadata: { decisionDeck: { ...decisionDeck, ...change } } };
}

const autonomy = { version: 1, maxRisk: "medium" } as const;
const findTask = vi.mocked(getWorkItemBySourceIntentId);
const createTask = vi.mocked(call);

function simulateCreationRace(winner: typeof task) {
	findTask.mockResolvedValueOnce(null).mockResolvedValueOnce(winner);
	createTask.mockRejectedValueOnce(new Error("unique source intent"));
}

beforeEach(() => {
	vi.resetAllMocks();
	vi.mocked(verifiedActiveWorkActor).mockResolvedValue({
		type: "tedi",
		id: request.creatorId,
	});
	vi.mocked(readOrgDispatchPolicyLayer).mockResolvedValue({ autonomy });
	vi.mocked(getWorkItemById).mockResolvedValue({
		id: sourceId,
		projectId: "project-fictional",
	} as NonNullable<Awaited<ReturnType<typeof getWorkItemById>>>);
	findTask.mockResolvedValue(null);
	vi.mocked(getDecisionLearningConfig).mockResolvedValue({
		deckCurators: [],
	} as unknown as Awaited<ReturnType<typeof getDecisionLearningConfig>>);
	createTask.mockResolvedValue(task);
});

describe("internal task decision adapter", () => {
	it("reuses the existing task in the caller's organization", async () => {
		findTask.mockResolvedValueOnce(task);
		await expect(run()).resolves.toMatchObject({ taskId: task.id });
		expect(findTask).toHaveBeenCalledWith(context.db, {
			orgId: request.orgId,
			sourceIntentId: "decision-owner-task:request-1",
		});
		expect(createTask).not.toHaveBeenCalled();
	});

	it("returns the winner of a concurrent creation without retrying the write", async () => {
		simulateCreationRace(task);
		await expect(run()).resolves.toMatchObject({ taskId: task.id });
		expect(createTask).toHaveBeenCalledOnce();
	});

	it.each([
		["was cancelled", { disposition: "cancelled" }],
		["belongs to another parent", { parentWorkItemId: "other-work" }],
		[
			"does not reserve sending for the owner",
			{ metadata: { ...task.metadata, sendingReservedForOwner: false } },
		],
	] as const)("does not reuse a task that %s", async (_reason, change) => {
		findTask.mockResolvedValueOnce({ ...task, ...change });
		await expect(run()).rejects.toMatchObject({ code: "CONFLICT" });
		expect(createTask).not.toHaveBeenCalled();
	});

	it("rejects a concurrent winner assigned to the wrong owner", async () => {
		simulateCreationRace({ ...task, accountableOwnerId: "other-person" });
		await expect(run()).rejects.toMatchObject({ code: "CONFLICT" });
	});

	it("returns not found for a request from another organization", async () => {
		await expect(run({ orgId: "other-org" })).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(createTask).not.toHaveBeenCalled();
	});

	it("rejects human actors before creation", async () => {
		vi.mocked(verifiedActiveWorkActor).mockResolvedValueOnce({
			type: "user",
			id: request.targetId,
		});
		await expect(run()).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(createTask).not.toHaveBeenCalled();
	});

	it("requires the author or a current curator grant", async () => {
		const nonAuthor = { creatorId: "other-tedi" };
		await expect(run(nonAuthor)).rejects.toMatchObject({ code: "FORBIDDEN" });
		vi.mocked(getDecisionLearningConfig).mockResolvedValueOnce({
			deckCurators: [
				{
					enabled: true,
					tediId: request.creatorId,
					recipientId: request.targetId,
				},
			],
		} as unknown as Awaited<ReturnType<typeof getDecisionLearningConfig>>);
		await run(nonAuthor);
		expect(createTask).toHaveBeenCalledExactlyOnceWith(
			expect.anything(),
			expect.objectContaining({
				parentWorkItemId: sourceId,
				accountableOwnerType: "user",
				accountableOwnerId: request.targetId,
				metadata: expect.objectContaining({ sendingReservedForOwner: true }),
			}),
			{ context },
		);
	});

	it("requires matching external-agent session ownership", async () => {
		vi.mocked(verifiedActiveWorkActor).mockResolvedValue({
			type: "external_agent",
			id: "agent-fictional",
			sessionId: "session-active",
			externalSessionKey: "key",
		});
		const agentAuthor = {
			creatorType: "external_agent",
			creatorId: "agent-fictional",
		};
		await expect(
			run({ ...agentAuthor, creatorSessionId: "old-session" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await run({ ...agentAuthor, creatorSessionId: "session-active" });
		expect(createTask).toHaveBeenCalledOnce();
	});

	it.each([
		["missing", null],
		["denied", { effect: "deny" as const, autonomy }],
		[
			"ask first",
			{ autonomy: { ...autonomy, askForClasses: ["internal.work.create"] } },
		],
	])("does not schedule a task under %s autonomy", async (_policy, layer) => {
		vi.mocked(readOrgDispatchPolicyLayer).mockResolvedValueOnce(layer);
		await expect(run()).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(createTask).not.toHaveBeenCalled();
	});

	it("does not schedule a task from an expired decision", async () => {
		await expect(
			run(withDeck({ expiresAt: "2020-01-01T00:00:00.000Z" })),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(createTask).not.toHaveBeenCalled();
	});

	it("rejects a caller-supplied change to the stored task", async () => {
		await expect(
			run({}, { ...effect, title: "Changed" }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(createTask).not.toHaveBeenCalled();
	});

	it.each([
		["a different parent", { workItemId: "different" }],
		["a handoff", { kind: "handoff" }],
		["an approval card", withDeck({ kind: "approval" })],
		[
			"an approval operation",
			{ metadata: { approvalOperation: "create_owner_task" } },
		],
		["a high-risk action", { metadata: { riskLevel: "high" } }],
		[
			"a reserved decision class",
			{ metadata: { decisionClass: "credentials.rotate" } },
		],
		["root consent metadata", { metadata: { protectedEffects: ["consent"] } }],
		[
			"consent in the decision deck",
			withDeck({ protectedEffects: ["consent"] }),
		],
	] as const)(
		"does not schedule a task from %s",
		async (_reason, overrides) => {
			await expect(run(overrides)).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(createTask).not.toHaveBeenCalled();
		},
	);

	it("never creates from a missing tenant-scoped parent", async () => {
		vi.mocked(getWorkItemById).mockResolvedValueOnce(null);
		await expect(run()).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(getWorkItemById).toHaveBeenCalledWith(
			context.db,
			sourceId,
			request.orgId,
		);
		expect(createTask).not.toHaveBeenCalled();
	});
});
