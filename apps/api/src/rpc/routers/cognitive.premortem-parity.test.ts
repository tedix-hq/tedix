import { createRouterClient } from "@orpc/server";
import type { SkillEntry } from "@tedix/db/schema/cognitive";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	getSkillEntry: vi.fn(),
	updateSkillEntry: vi.fn(),
	computeSkillPromotionBlockers: vi.fn(),
	markRowsRead: vi.fn(),
	deleteSkillSchedule: vi.fn(),
	getSkillSchedule: vi.fn(),
	upsertSkillSchedule: vi.fn(),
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
vi.mock("@tedix/db/queries/cognitive/skill-crud", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/cognitive/skill-crud")
	>()),
	updateSkillEntry: mocks.updateSkillEntry,
}));

vi.mock(
	"@tedix/db/queries/cognitive/skill-promotion",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/cognitive/skill-promotion")
		>()),
		computeSkillPromotionBlockers: mocks.computeSkillPromotionBlockers,
	}),
);

vi.mock("@tedix/db/queries/read-marks", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/read-marks")>()),
	markRowsRead: mocks.markRowsRead,
}));

vi.mock(
	"@tedix/db/queries/skill-schedules/lifecycle",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/skill-schedules/lifecycle")
		>()),
		deleteSkillSchedule: mocks.deleteSkillSchedule,
		upsertSkillSchedule: mocks.upsertSkillSchedule,
	}),
);
vi.mock("@tedix/db/queries/skill-schedules/reads", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/skill-schedules/reads")
	>()),
	getSkillSchedule: mocks.getSkillSchedule,
}));

import { skillsContractRouter } from "./cognitive";

const ORG_ID = "org-1";
const SKILL_ID = "skill-1";

function skillFixture(): SkillEntry {
	return {
		id: SKILL_ID,
		organizationId: ORG_ID,
		tediId: "tedi-author",
		proposedByTediId: "tedi-author",
		domainId: null,
		title: "Deploy reconciler",
		slug: "deploy-reconciler",
		description: null,
		content: "# Skill",
		files: null,
		inputSchema: null,
		successCount: 0,
		failureCount: 0,
		lastUsedAt: null,
		avgDurationMs: null,
		revision: 1,
		revisionReasoning: null,
		supersedesId: null,
		sourceSkillId: null,
		sourceRevision: null,
		visibility: "private",
		agentSkillsFormat: null,
		r2Path: null,
		appId: null,
		toolIds: null,
		summary: null,
		tags: [],
		audience: null,
		preconditions: null,
		lifecycleState: "proven",
		reviewFlaggedAt: null,
		reviewFlagReason: null,
		paceLayer: "differentiation",
		createdAt: "2026-07-01T00:00:00.000Z",
		updatedAt: "2026-07-01T00:00:00.000Z",
	};
}

function createClient(auth: Partial<BaseContext> = {}) {
	const context = {
		db: {} as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG_ID,
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/skills"),
		authType: "apikey",
		apiKey: {
			id: "api-key-1",
			name: "test",
			organizationId: ORG_ID,
			scopes: ["*"],
		},
		...auth,
	} satisfies BaseContext;
	return createRouterClient(skillsContractRouter, { context });
}

function createTediClient(procedure: "improve" | "applyWorkshop") {
	return createClient({
		authType: "service-binding",
		apiKey: undefined,
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Mcp-Tool-Id": `skills:${procedure}`,
			"X-Tedix-Tedi-Scopes": "mcp:skills",
		}),
		tediId: "tedi-reviewer",
		tediScopes: ["mcp:skills"],
	});
}

const PREMORTEM = {
	failureModes: [
		"upstream schema drift breaks the workflow silently",
		"expired credentials make every call fail closed",
	],
	rollback: "demote the skill back to proven and restore revision N-1",
};

let skill: SkillEntry;
beforeEach(() => {
	vi.resetAllMocks();
	skill = skillFixture();
	mocks.getSkillEntry.mockImplementation(
		async (_db, id: string, orgId?: string) =>
			id === skill.id && (orgId === undefined || orgId === skill.organizationId)
				? skill
				: undefined,
	);
	mocks.computeSkillPromotionBlockers.mockResolvedValue([]);
	mocks.getSkillSchedule.mockResolvedValue(null);
});

it.each(["improve", "applyWorkshop", "promote"] as const)(
	"skills.%s hides a skill from another organization",
	async (procedure) => {
		skill.organizationId = "org-other";
		await expect(
			createClient()[procedure]({ id: SKILL_ID }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(mocks.updateSkillEntry).not.toHaveBeenCalled();
	},
);

describe("skills.improve premortem parity", () => {
	const crystallize = {
		id: SKILL_ID,
		lifecycleState: "crystallized",
		validate: "skip",
	} as const;

	it("requires a premortem or waiver even when an operator forces the transition", async () => {
		await expect(
			createClient().improve({ ...crystallize, force: true }),
		).rejects.toThrow(/premortem/);
		expect(mocks.updateSkillEntry).not.toHaveBeenCalled();
	});

	it("records an operator's waiver when crystallizing a skill", async () => {
		await createClient().improve({
			...crystallize,
			force: true,
			skipPremortemReason: "one-shot migration, rollback documented",
		});
		expect(mocks.updateSkillEntry.mock.lastCall?.[2]).toMatchObject({
			lifecycleState: "crystallized",
			revisionReasoning: expect.stringContaining(
				"Premortem skipped by operator: one-shot migration, rollback documented",
			),
		});
	});

	it("records the premortem alongside the operator's reasoning", async () => {
		await createClient().improve({
			...crystallize,
			force: true,
			revisionReasoning: "Compressing into muscle memory.",
			premortem: PREMORTEM,
		});
		expect(mocks.updateSkillEntry.mock.lastCall?.[2]).toMatchObject({
			revisionReasoning: expect.stringMatching(
				/Compressing into muscle memory.*upstream schema drift.*restore revision N-1/s,
			),
		});
	});

	it("rejects a tedi's attempt to waive the premortem", async () => {
		await expect(
			createTediClient("improve").improve({
				...crystallize,
				skipPremortemReason: "trust me, it is fine",
			}),
		).rejects.toThrow(/operator-only/);
		expect(mocks.updateSkillEntry).not.toHaveBeenCalled();
	});
});

describe("skills.applyWorkshop", () => {
	const crystallize = { id: SKILL_ID, lifecycleState: "crystallized" } as const;

	beforeEach(() => {
		skill.lifecycleState = "draft";
	});

	it("clamps a tedi's crystallization request to active and records why", async () => {
		const result =
			await createTediClient("applyWorkshop").applyWorkshop(crystallize);
		expect(result.changes).toContainEqual(
			expect.objectContaining({
				code: "TEDI_APPLY_LIFECYCLE_CLAMPED",
				before: "crystallized",
				after: "active",
			}),
		);
		expect(mocks.updateSkillEntry.mock.lastCall?.[2]).toMatchObject({
			lifecycleState: "active",
			revisionReasoning: expect.stringContaining("force ceiling"),
		});
	});

	it("a tedi cannot apply a proposal that carries automation", async () => {
		skill.files = { "scripts/workflow.ts": "export default {}" };
		await expect(
			createTediClient("applyWorkshop").applyWorkshop({
				id: SKILL_ID,
				lifecycleState: "active",
			}),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("signed-in owner or admin"),
		});
		expect(mocks.updateSkillEntry).not.toHaveBeenCalled();
	});

	it("lets an operator crystallize a proposal with a premortem", async () => {
		await createClient().applyWorkshop({
			...crystallize,
			premortem: PREMORTEM,
		});
		expect(mocks.updateSkillEntry.mock.lastCall?.[2]).toMatchObject({
			lifecycleState: "crystallized",
		});
	});
});

describe("skills.promote", () => {
	const SCHEDULED_CONTENT = `---
name: weekly-report
capabilities:
  schedule:
    cron: "0 8 * * 1"
---
# Weekly report`;

	beforeEach(() => {
		skill.lifecycleState = "active";
	});

	it("rejects a scheduled skill and names the improve_skills force path", async () => {
		skill.content = SCHEDULED_CONTENT;
		await expect(
			createClient().promote({ id: SKILL_ID, dryRun: false }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(/improve_skills.*force: true/s),
			data: {
				blockers: [expect.objectContaining({ code: "SKILL_SCHEDULE_INVALID" })],
			},
		});
		expect(mocks.updateSkillEntry).not.toHaveBeenCalled();
	});

	it("returns the promotion blocker without writing or marking the skill read", async () => {
		skill.tediId = null;
		mocks.computeSkillPromotionBlockers.mockResolvedValue([
			{ code: "BASELINE_SLUG_EXISTS", field: "slug" },
		]);
		await expect(
			createClient().promote({ id: SKILL_ID, dryRun: false }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			data: {
				blockers: [expect.objectContaining({ code: "BASELINE_SLUG_EXISTS" })],
			},
		});
		expect(mocks.updateSkillEntry).not.toHaveBeenCalled();
		expect(mocks.markRowsRead).not.toHaveBeenCalled();
	});

	it("cannot activate a workflow improvement through ordinary promotion", async () => {
		skill.tags = ["workflow-improvement"];
		await expect(
			createClient().promote({ id: SKILL_ID, dryRun: false }),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("activateWorkflowImprovement"),
		});
		expect(mocks.updateSkillEntry).not.toHaveBeenCalled();
	});

	it("moves an unscheduled skill out of tedi ownership and marks it read in its organization", async () => {
		const client = createClient({
			authType: "user",
			apiKey: undefined,
			user: { sub: "user-1" },
			userRole: "owner",
		});
		await client.promote({ id: SKILL_ID, dryRun: false });
		expect(mocks.markRowsRead).toHaveBeenCalledWith(
			expect.anything(),
			ORG_ID,
			"skill",
			[SKILL_ID],
		);
		expect(mocks.updateSkillEntry.mock.lastCall?.[2]).toMatchObject({
			tediId: null,
		});
	});
});
