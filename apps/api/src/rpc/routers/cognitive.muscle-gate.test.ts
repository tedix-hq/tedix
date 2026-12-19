import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	getSkillEntry: vi.fn(),
	crystallizeMuscleFromSkill: vi.fn(),
	getMuscleMemoryById: vi.fn(),
	recordMuscleUsage: vi.fn(),
	loadSkillUsageSignals: vi.fn(),
	recordSkillUsageEvent: vi.fn(),
}));

vi.mock(
	"@tedix/db/queries/cognitive/skill-lookups",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/cognitive/skill-lookups")
		>()),
		getSkillEntry: mocks.getSkillEntry,
	}),
);

vi.mock(
	"@tedix/db/queries/cognitive/skill-crystallization",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/cognitive/skill-crystallization")
		>()),
		crystallizeMuscleFromSkill: mocks.crystallizeMuscleFromSkill,
	}),
);

vi.mock(
	"@tedix/db/queries/cognitive/muscle-memory",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/cognitive/muscle-memory")
		>()),
		getMuscleMemoryById: mocks.getMuscleMemoryById,
		recordMuscleUsage: mocks.recordMuscleUsage,
	}),
);

vi.mock("@tedix/db/queries/skill-failure-signals", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/skill-failure-signals")
	>()),
	loadSkillUsageSignals: mocks.loadSkillUsageSignals,
}));

vi.mock("@tedix/db/queries/skill-usage", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/skill-usage")>()),
	recordSkillUsageEvent: mocks.recordSkillUsageEvent,
}));

import { muscleContractRouter } from "./cognitive";

const ORG_ID = "org-1";

const SKILL = {
	id: "skill-1",
	organizationId: ORG_ID,
	tediId: "tedi-author",
	proposedByTediId: "tedi-author",
	lifecycleState: "proven",
	paceLayer: "differentiation",
	revisionReasoning: null,
	title: "Deploy reconciler",
	content: "# Skill",
};

const MUSCLE_ENTRY = {
	id: "muscle-1",
	tediId: "tedi-owner",
	organizationId: ORG_ID,
	kind: "action_template",
	name: "deploy-reconciler",
	description: null,
	r2Path: null,
	usageCount: 0,
	successCount: 0,
	failureCount: 0,
	lastUsedAt: null,
	origin: "from_skill",
	version: 1,
	sourceSkillId: "skill-1",
	codeModule: null,
	allowedNamespaces: null,
	createdAt: "2026-07-16T00:00:00.000Z",
	updatedAt: "2026-07-16T00:00:00.000Z",
};

const PROVEN_SIGNALS = {
	verifiedSuccessCount: 5,
	recentOutcomes: ["success", "success", "success", "success", "success"],
};

const PREMORTEM = {
	failureModes: [
		"upstream schema drift breaks the workflow silently",
		"expired credentials make every call fail closed",
	],
	rollback: "delete the muscle entry and demote the skill back to proven",
};

const operator: Partial<BaseContext> = {
	authType: "apikey",
	apiKey: {
		id: "api-key-1",
		name: "test",
		organizationId: ORG_ID,
		scopes: ["*"],
	},
};

function createClient(auth: Partial<BaseContext> = operator) {
	const context = {
		db: {} as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/muscle"),
		user: undefined,
		...auth,
	} as BaseContext;
	return createRouterClient(muscleContractRouter, { context });
}

function agentClient(tediId?: string) {
	return createClient({
		authType: "service-binding",
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Mcp-Tool-Id": "muscle:crystallize",
			...(tediId ? { "X-Tedix-Tedi-Scopes": "mcp:skills" } : {}),
		}),
		...(tediId ? { tediId, tediScopes: ["mcp:skills"] } : {}),
	});
}

const CRYSTALLIZE_INPUT = {
	tediId: "tedi-owner",
	skillId: "skill-1",
	kind: "action_template" as const,
	name: "deploy-reconciler",
};

beforeEach(() => vi.clearAllMocks());

describe("muscle.crystallize gating", () => {
	beforeEach(() => {
		mocks.getSkillEntry.mockResolvedValue(SKILL);
		mocks.loadSkillUsageSignals.mockResolvedValue(PROVEN_SIGNALS);
		mocks.crystallizeMuscleFromSkill.mockResolvedValue(MUSCLE_ENTRY);
	});

	it("404s a skill outside the caller's org and never reaches the db writer", async () => {
		mocks.getSkillEntry.mockResolvedValue(undefined);
		await expect(
			createClient().crystallize(CRYSTALLIZE_INPUT),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.getSkillEntry).toHaveBeenCalledWith(
			expect.anything(),
			"skill-1",
			ORG_ID,
		);
		expect(mocks.crystallizeMuscleFromSkill).not.toHaveBeenCalled();
	});

	it.each([
		["too few verified successes", 2, ["success", "success"]],
		["an unrecovered failure", 5, ["failure", "success", "success"]],
	] as const)(
		"rejects evidence with %s",
		async (_, verifiedSuccessCount, recentOutcomes) => {
			mocks.loadSkillUsageSignals.mockResolvedValue({
				verifiedSuccessCount,
				recentOutcomes,
			});
			await expect(
				createClient().crystallize({
					...CRYSTALLIZE_INPUT,
					premortem: PREMORTEM,
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expect(mocks.crystallizeMuscleFromSkill).not.toHaveBeenCalled();
		},
	);

	it.each([
		["missing premortem", "tedi-reviewer", {}, /premortem/],
		[
			"operator-only waiver",
			"tedi-reviewer",
			{ skipPremortemReason: "trust me, it is fine" },
			/operator-only/,
		],
		["self-approval", "tedi-author", { premortem: PREMORTEM }, /never approve/],
		[
			"anonymous credentials",
			undefined,
			{ premortem: PREMORTEM },
			/Delegated service-binding scope/,
		],
	] as const)(
		"rejects %s without writing",
		async (_, tediId, review, reason) => {
			await expect(
				agentClient(tediId).crystallize({ ...CRYSTALLIZE_INPUT, ...review }),
			).rejects.toThrow(reason);
			expect(mocks.crystallizeMuscleFromSkill).not.toHaveBeenCalled();
		},
	);

	it("records the independent reviewer and premortem", async () => {
		await agentClient("tedi-reviewer").crystallize({
			...CRYSTALLIZE_INPUT,
			premortem: PREMORTEM,
		});
		expect(mocks.crystallizeMuscleFromSkill).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: ORG_ID,
				skillId: "skill-1",
				authority: { kind: "tedi", tediId: "tedi-reviewer" },
				revisionReasoning: expect.stringContaining(PREMORTEM.rollback),
			}),
		);
	});

	it("an operator may skip the premortem with a logged reason", async () => {
		const reason = "one-shot migration, rollback documented";
		await createClient().crystallize({
			...CRYSTALLIZE_INPUT,
			skipPremortemReason: reason,
		});
		expect(mocks.crystallizeMuscleFromSkill).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				authority: { kind: "operator" },
				revisionReasoning: expect.stringContaining(reason),
			}),
		);
	});
});

describe("muscle.usage org scoping", () => {
	it("404s a foreign-org muscle id — no counter write, no ledger stamp", async () => {
		mocks.getMuscleMemoryById.mockResolvedValue(undefined);
		await expect(
			createClient().usage({ id: "muscle-other-org", success: true }),
		).rejects.toMatchObject({ code: "NOT_FOUND" });
		expect(mocks.getMuscleMemoryById).toHaveBeenCalledWith(
			expect.anything(),
			"muscle-other-org",
			ORG_ID,
		);
		expect(mocks.recordMuscleUsage).not.toHaveBeenCalled();
		expect(mocks.recordSkillUsageEvent).not.toHaveBeenCalled();
	});

	it("records org-scoped usage and stamps the source skill's ledger", async () => {
		mocks.getMuscleMemoryById.mockResolvedValue(MUSCLE_ENTRY);
		mocks.recordMuscleUsage.mockResolvedValue(MUSCLE_ENTRY);
		await createClient().usage({ id: "muscle-1", success: true });
		expect(mocks.recordMuscleUsage).toHaveBeenCalledWith(
			expect.anything(),
			"muscle-1",
			true,
			ORG_ID,
		);
		expect(mocks.recordSkillUsageEvent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: ORG_ID,
				skillId: "skill-1",
				source: "muscle_memory",
				success: true,
			}),
		);
	});
});
