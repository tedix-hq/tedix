import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { WorkAttempt } from "@tedix/db/schema/work-attempts";
import type { WorkItem } from "@tedix/db/schema/work-items";
import type { BaseContext } from "../../orpc";

const attempts = vi.hoisted(() => ({ list: vi.fn(), admission: vi.fn() }));
vi.mock("@tedix/db/queries/work-items/attempt-authority", () => ({
	attemptSessionEditedWork: vi.fn().mockResolvedValue(false),
}));
vi.mock("@tedix/db/queries/work-items/attempt-reads", () => ({
	listWorkItemAttempts: attempts.list,
	getRecordedWorkItemAttempt: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/attempt-repository", () => ({
	getWorkAttemptRepositoryAdmission: attempts.admission,
}));

const artifact = vi.hoisted(() => ({
	evidence: vi.fn(),
	run: vi.fn(),
	skill: vi.fn(),
}));
vi.mock("@tedix/db/queries/work-items/evidence", () => ({
	getWorkItemEvidence: artifact.evidence,
}));
vi.mock("@tedix/db/queries/skill-runs/reports", () => ({
	getSkillRun: artifact.run,
}));
vi.mock("@tedix/db/queries/cognitive/skill-lookups", () => ({
	getSkillEntry: artifact.skill,
}));

const delegation = vi.hoisted(() => ({ approver: vi.fn() }));
vi.mock(
	"@tedix/db/queries/work-items/approval-delegates",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/work-items/approval-delegates")
		>()),
		delegatedApprover: delegation.approver,
	}),
);
const tediLookup = vi.hoisted(() => ({ get: vi.fn() }));
vi.mock("@tedix/db/queries/tedi-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediById: tediLookup.get,
}));
const principal = vi.hoisted(() => ({ actor: vi.fn() }));
vi.mock("../work-items-principal", async (importOriginal) => ({
	...(await importOriginal<typeof import("../work-items-principal")>()),
	verifiedActiveWorkActor: principal.actor,
}));

const completion = vi.hoisted(() => ({ get: vi.fn(), complete: vi.fn() }));
vi.mock(
	"@tedix/db/queries/work-items/work-item-reads",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/work-items/work-item-reads")
		>()),
		getWorkItemById: completion.get,
	}),
);
vi.mock(
	"@tedix/db/queries/work-items/work-item-complete",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/work-items/work-item-complete")
		>()),
		completeWorkItem: completion.complete,
	}),
);
vi.mock("../../../services/learning-interaction-recorder", () => ({
	recordObservedLearningInteraction: vi.fn(),
}));
vi.mock("@tedix/db/queries/runner-policy", async (importOriginal) => {
	const { defaultRunnerChecks } =
		await import("@tedix/api-contract/schemas/runner-policy");
	return {
		...(await importOriginal<
			typeof import("@tedix/db/queries/runner-policy")
		>()),
		getRunnerChecks: async () => ({
			...defaultRunnerChecks,
			ownerOnly: ["credentials"],
		}),
	};
});

import { completeProcedure } from "./work-item-complete";
import {
	canCompleteOwnSucceededAttempt,
	leadAgentCompletion,
	ownAttemptCompletionProblem,
} from "./attempt-completion-policy";
import { workItemStewardActor } from "./steward-policy";

const AGENT = "11111111-1111-4111-8111-111111111111";
const SESSION = "22222222-2222-4222-8222-222222222222";
const WORK_ID = "33333333-3333-4333-8333-333333333333";
const DONE = "The accepted result is verified.";
const actor = {
	type: "external_agent",
	id: AGENT,
	sessionId: SESSION,
} as const;
const context = {
	db: {},
	env: { ENVIRONMENT: "development" },
} as unknown as BaseContext;
const settlement = { mode: "commit", commitShas: ["a".repeat(40)] };
const laneResult = {
	outcome: "completed",
	workItemId: WORK_ID,
	workVersion: 1,
	contractVersion: 1,
	outcomeText: DONE,
};

function item(overrides: Partial<WorkItem> = {}): WorkItem {
	return {
		id: WORK_ID,
		orgId: "44444444-4444-4444-8444-444444444444",
		disposition: "accepted",
		workKind: "coding",
		version: 1,
		admissionSpecRevision: "current-spec",
		title: "Fence the provider registration cache",
		description: "Keep stale loads from refilling scopes.",
		acceptanceContract: { version: 1, doneLooksLike: DONE },
		requiredAuthorities: [],
		...overrides,
	} as WorkItem;
}

function attempt(overrides: Partial<WorkAttempt> = {}): WorkAttempt {
	return {
		executorType: "external_agent",
		executorId: AGENT,
		executorSessionId: SESSION,
		outcome: "succeeded",
		metadata: { dispatchVersion: 1, laneResult, settlement },
		...overrides,
	} as WorkAttempt;
}

function latest(recorded: WorkAttempt) {
	attempts.list.mockResolvedValue({ data: [recorded], nextCursor: null });
}

function complete(work: WorkItem) {
	principal.actor.mockResolvedValue(actor);
	completion.get.mockResolvedValue(work);
	completion.complete.mockResolvedValue({ ...work, disposition: "completed" });
	return completeProcedure["~orpc"].handler!({
		input: { id: work.id },
		context: { ...context, organizationId: work.orgId },
		path: ["workItems", "complete"],
		procedure: completeProcedure,
		signal: undefined,
		lastEventId: undefined,
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	attempts.admission.mockResolvedValue({
		workItemVersion: 1,
		admissionSpecRevision: "current-spec",
	});
	latest(attempt());
});

it("rejects completion outside the caller's organization before resolving an actor", async () => {
	await expect(
		workItemStewardActor(
			{ ...context, organizationId: "other-organization" },
			item(),
			"completion",
		),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	expect(principal.actor).not.toHaveBeenCalled();
});

describe("canCompleteOwnSucceededAttempt", () => {
	const allowed = (work = item(), sessionId: string | null = SESSION) =>
		canCompleteOwnSucceededAttempt(context, work, { id: AGENT, sessionId });

	it("lets the agent complete an accepted item its own succeeded settle proved with a commit", async () => {
		await expect(allowed()).resolves.toBe(true);
		expect(attempts.list).toHaveBeenCalledWith(context.db, {
			orgId: item().orgId,
			workItemId: item().id,
			limit: 1,
		});
	});

	it("attributes direct CLI coding completion to the delivering session", async () => {
		const work = item({ title: "Simplify the OAuth consent screen" });
		latest(attempt({ metadata: { settlement } }));
		await complete(work);
		expect(completion.complete).toHaveBeenCalledWith(
			context.db,
			expect.objectContaining({
				workItemId: work.id,
				expectedWorkItemVersion: work.version,
				actor,
			}),
		);
	});

	it.each<[string, Partial<WorkAttempt>]>([
		["another agent's attempt", { executorId: "other-agent" }],
		["another session of the same agent", { executorSessionId: "other" }],
		["a failed settle", { outcome: "failed" }],
		["a tedi attempt", { executorType: "tedi" }],
	])("refuses %s", async (_label, overrides) => {
		latest(attempt(overrides));
		await expect(allowed()).resolves.toBe(false);
	});

	it("accepts an exact already-satisfied declaration", async () => {
		latest(
			attempt({
				metadata: {
					dispatchVersion: 1,
					laneResult: { ...laneResult, outcome: "already_satisfied" },
					settlement,
				},
			}),
		);
		await expect(allowed()).resolves.toBe(true);
	});

	it("requires the configured organization skill result to belong to this Attempt", async () => {
		const proof = {
			mode: "skill_revision",
			skillId: "skill",
			skillRevision: 3,
			skillRunId: "run",
			evidenceId: AGENT,
			evidenceUri: "skill://runs/run",
		};
		const work = item({
			metadata: {
				artifactKind: proof.mode,
				artifactSkillId: proof.skillId,
				artifactSkillRevision: proof.skillRevision,
			},
		});
		const recorded = attempt({
			id: "current",
			metadata: { dispatchVersion: 1, laneResult, settlement: proof },
		});
		const evidence = { kind: proof.mode, uri: proof.evidenceUri };
		artifact.run.mockResolvedValue({
			status: "completed",
			skillId: proof.skillId,
			skillRevision: proof.skillRevision,
			workItemId: work.id,
		});
		artifact.skill.mockResolvedValue({
			organizationId: work.orgId,
			lifecycleState: "active",
			revision: proof.skillRevision,
		});
		artifact.evidence.mockResolvedValueOnce({
			...evidence,
			attemptId: "other",
		});
		await expect(
			ownAttemptCompletionProblem(context, work, recorded),
		).resolves.toMatch(
			/Submit evidence for this artifact on the admitted Attempt/,
		);
		artifact.evidence.mockResolvedValueOnce({
			...evidence,
			attemptId: recorded.id,
		});
		latest(recorded);
		await expect(allowed(work)).resolves.toBe(true);
	});

	it("requires accepted Work, a verified session and a recorded Attempt", async () => {
		await expect(allowed(item({ disposition: "proposed" }))).resolves.toBe(
			false,
		);
		await expect(allowed(item(), null)).resolves.toBe(false);
		attempts.list.mockResolvedValue({ data: [], nextCursor: null });
		await expect(allowed()).resolves.toBe(false);
	});

	it("lets the delivering agent close non-coding verification without a commit", async () => {
		const work = item({
			workKind: "operations",
			title: "Verify gateway session audit deployment",
			description: "Earlier incident: rotate expired credentials.",
			requiredAuthorities: ["work-read"],
		});
		latest(attempt({ metadata: { dispatchVersion: 1, laneResult } }));
		await expect(allowed(work)).resolves.toBe(true);
	});
});

describe("ownAttemptCompletionProblem", () => {
	it.each([
		["missing commit", {}],
		[
			"abbreviated commit",
			{ settlement: { mode: "commit", commitShas: ["abc"] } },
		],
	] satisfies [string, WorkAttempt["metadata"]][])(
		"explains a %s",
		async (_label, metadata) => {
			await expect(
				ownAttemptCompletionProblem(context, item(), attempt({ metadata })),
			).resolves.toMatch(/requires full commit IDs or verified delivery/);
		},
	);

	it.each([{ version: 2 }, { admissionSpecRevision: "changed-spec" }])(
		"explains a stale admission: %j",
		async (changes) => {
			await expect(
				ownAttemptCompletionProblem(
					context,
					item(changes),
					attempt({ metadata: { settlement } }),
				),
			).resolves.toMatch(/admitted for a different Work revision/);
		},
	);

	it.each([
		["missing lane result", { lane: true }],
		["stale dispatch", { dispatchVersion: 2, laneResult }],
		[
			"incomplete outcome",
			{
				dispatchVersion: 1,
				laneResult: { ...laneResult, outcome: "incomplete" },
			},
		],
		[
			"another Work Item",
			{
				dispatchVersion: 1,
				laneResult: { ...laneResult, workItemId: "other" },
			},
		],
		[
			"wrong Work revision",
			{ dispatchVersion: 1, laneResult: { ...laneResult, workVersion: 2 } },
		],
		[
			"wrong contract revision",
			{ dispatchVersion: 1, laneResult: { ...laneResult, contractVersion: 2 } },
		],
		[
			"partial outcome text",
			{
				dispatchVersion: 1,
				laneResult: { ...laneResult, outcomeText: "Only a subtask was done" },
			},
		],
	] satisfies [string, WorkAttempt["metadata"]][])(
		"explains a dispatcher refusal: %s",
		async (_label, metadata) => {
			const recorded = attempt({ metadata: { ...metadata, settlement } });
			await expect(
				ownAttemptCompletionProblem(context, item(), recorded),
			).resolves.toMatch(
				/declaration for this Work revision and its accepted outcome/,
			);
		},
	);

	it("explains why a direct non-coding settle cannot close Work", async () => {
		const work = item({ workKind: "operations" });
		const recorded = attempt({ metadata: {} });
		await expect(
			ownAttemptCompletionProblem(context, work, recorded),
		).resolves.toMatch(
			/requires the Work owner or a declared dispatcher outcome/,
		);
	});

	it("names the reserved authority even when the accepted outcome sounds harmless", async () => {
		const work = item({ requiredAuthorities: ["credentials"] });
		await expect(
			ownAttemptCompletionProblem(context, work, attempt()),
		).resolves.toMatch(/needs credentials for its owner to complete/);
	});
});

describe("leadAgentCompletion", () => {
	const OWNER = "55555555-5555-4555-8555-555555555555";
	const ATTEMPT_ID = "66666666-6666-4666-8666-666666666666";
	const owned = (overrides: Partial<WorkItem> = {}) =>
		item({
			accountableOwnerType: "user",
			accountableOwnerId: OWNER,
			...overrides,
		});
	const lead = (work = owned()) => leadAgentCompletion(context, work, actor);
	const settledAttempt = (overrides: Partial<WorkAttempt> = {}) =>
		attempt({
			id: ATTEMPT_ID,
			runtimeState: "finished",
			executorId: "worker-agent",
			...overrides,
		});

	beforeEach(() => {
		delegation.approver.mockResolvedValue({
			ownerId: OWNER,
			actorType: "external_agent",
			actorId: AGENT,
			actorName: "Lead agent",
			reason: "delegated",
		});
		latest(settledAttempt());
	});

	it("accepts a landed_unverified settle with a commit", async () => {
		latest(settledAttempt({ outcome: "landed_unverified" }));
		await expect(lead()).resolves.toEqual({
			onBehalfOf: { type: "user", id: OWNER },
			attemptId: ATTEMPT_ID,
		});
		expect(delegation.approver).toHaveBeenCalledWith(context.db, {
			orgId: owned().orgId,
			ownerId: OWNER,
			actor: { type: "external_agent", id: AGENT },
		});
	});

	it("resolves a tedi-owned item's delegation through its owning person", async () => {
		tediLookup.get.mockResolvedValue({
			organizationId: owned().orgId,
			status: "active",
			retiredAt: null,
			ownerUserId: OWNER,
		});
		await expect(
			lead(
				owned({ accountableOwnerType: "tedi", accountableOwnerId: "tedi-1" }),
			),
		).resolves.toMatchObject({ attemptId: ATTEMPT_ID });
		expect(delegation.approver).toHaveBeenCalledWith(
			context.db,
			expect.objectContaining({ ownerId: OWNER }),
		);
	});

	it("refuses an agent without delegation from the owner", async () => {
		delegation.approver.mockResolvedValueOnce(null);
		await expect(lead()).resolves.toBeNull();
	});

	it.each<[string, Partial<WorkAttempt>]>([
		["a failed settle", { outcome: "failed" }],
		["an Attempt that has not finished", { runtimeState: "running" }],
		[
			"a landed_unverified settle without a commit",
			{ outcome: "landed_unverified", metadata: {} },
		],
	])("refuses %s", async (_label, overrides) => {
		latest(settledAttempt(overrides));
		await expect(lead()).resolves.toBeNull();
	});

	it("passes the delegated owner and Attempt to the completion write for succeeded coding Work without a commit", async () => {
		const work = owned();
		latest(settledAttempt({ metadata: {} }));
		await complete(work);
		expect(completion.complete).toHaveBeenCalledWith(
			context.db,
			expect.objectContaining({
				workItemId: work.id,
				expectedWorkItemVersion: work.version,
				actor: {
					...actor,
					delegatedCompletion: {
						onBehalfOf: { type: "user", id: OWNER },
						attemptId: ATTEMPT_ID,
					},
				},
			}),
		);
	});

	it("refuses delegated completion after the Work revision changes", async () => {
		await expect(lead(owned({ version: 2 }))).resolves.toBeNull();
	});

	it("refuses delegated completion for Work requiring a reserved authority", async () => {
		await expect(
			lead(owned({ requiredAuthorities: ["credentials"] })),
		).resolves.toBeNull();
	});

	it("refuses unowned items", async () => {
		await expect(
			lead(
				owned({ accountableOwnerType: "system", accountableOwnerId: "ops" }),
			),
		).resolves.toBeNull();
	});
});
