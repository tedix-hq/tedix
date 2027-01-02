import { runInNewContext } from "node:vm";
import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { createRouterClient } from "@orpc/server";
import type { SkillEntry } from "@tedix/db/schema/cognitive";
import { dispatcherHealthReports } from "@tedix/db/schema-pg/tables/external-agents";
import {
	skillEntries,
	skillSchedules,
} from "@tedix/db/schema-pg/tables/skills";
import { projects } from "@tedix/db/schema-pg/tables/work";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
} from "../../../test/core-postgres";
import { admitScheduledRun } from "../../services/skill-schedule-admission";
import type { BaseContext } from "../orpc";
import { userContext, apiKeyContext } from "../test-context";

/**
 * Editing a scheduled skill with skills.improve (improve_skills) creates a new
 * revision and preserves lifecycle. Existing draft schedules pause until
 * activation; new drafts still get none.
 */

const mocks = vi.hoisted(() => ({
	getSkillEntry: vi.fn(),
	updateSkillEntry: vi.fn(),
	deleteSkillSchedule: vi.fn(),
	pauseSkillSchedule: vi.fn(),
	getSkillSchedule: vi.fn(),
	upsertSkillSchedule: vi.fn(),
	listFactoryHealth: vi.fn(),
	workspaceRole: vi.fn(),
}));

vi.mock("./workspace-guards", async (importOriginal) => ({
	...(await importOriginal<typeof import("./workspace-guards")>()),
	requireWorkspace: vi.fn(),
}));
vi.mock(
	"@tedix/db/queries/os-workspace-access/roles",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/os-workspace-access/roles")
		>()),
		readWorkspaceRuntimeRole: mocks.workspaceRole,
	}),
);

vi.mock(
	"@tedix/db/queries/cognitive/skill-lookups",
	async (importOriginal) => ({
		...(await importOriginal<Record<string, unknown>>()),
		getSkillEntry: mocks.getSkillEntry,
	}),
);
vi.mock("@tedix/db/queries/cognitive/skill-crud", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	updateSkillEntry: mocks.updateSkillEntry,
}));

vi.mock(
	"@tedix/db/queries/skill-schedules/lifecycle",
	async (importOriginal) => ({
		...(await importOriginal<Record<string, unknown>>()),
		deleteSkillSchedule: mocks.deleteSkillSchedule,
		pauseSkillSchedule: mocks.pauseSkillSchedule,
		upsertSkillSchedule: mocks.upsertSkillSchedule,
	}),
);
vi.mock("@tedix/db/queries/skill-schedules/reads", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	getSkillSchedule: mocks.getSkillSchedule,
}));

import { skillsContractRouter } from "./cognitive";
import {
	archiveFactoryProcedure,
	pauseFactoryProcedure,
	resumeFactoryProcedure,
} from "./project-factories";
import { syncSkillScheduleProjection } from "./cognitive-skill-shared";

vi.mock("@tedix/db/queries/factories/health", async (importOriginal) => ({
	...(await importOriginal<Record<string, unknown>>()),
	listFactoryHealth: mocks.listFactoryHealth,
}));

const ORG_ID = "org-1";
const OWNER = "tedi-owner";
const SCHEDULED_DOC =
	'---\nname: nightly-ingest\ncapabilities:\n  schedule:\n    cron: "0 2 * * *"\n---\n# Nightly ingest\n\nVersion 1.';
const RUN_FILES = {
	"scripts/workflow.ts":
		"export default { async run(event, step) { return { ok: true }; } };",
};

function skillFixture(overrides: Partial<SkillEntry> = {}): SkillEntry {
	return {
		id: "skill-1",
		organizationId: ORG_ID,
		tediId: OWNER,
		title: "Nightly ingest",
		slug: "nightly-ingest",
		content: SCHEDULED_DOC,
		files: { "scripts/workflow.ts": "export default {}" },
		successCount: 12,
		failureCount: 0,
		revision: 7,
		visibility: "org",
		lifecycleState: "active",
		paceLayer: "differentiation",
		...overrides,
	} as SkillEntry;
}

const STORED_SCHEDULE = {
	id: "schedule-1",
	organizationId: ORG_ID,
	skillId: "skill-1",
	tediId: OWNER,
	cron: "0 2 * * *",
	params: {},
	enabled: true,
	nextFireAt: "2999-01-01T02:00:00.000Z",
};

/** The owning tedi edits its own skill over the trusted service binding. */
function ownerContext(): BaseContext {
	return {
		authType: "service-binding",
		db: {} as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers({
			"X-Service-Binding": "true",
			"X-Tedix-Mcp-Tool-Id": "skills:improve",
			"X-Tedix-Tedi-Scopes": "mcp:skills",
		}),
		organizationId: ORG_ID,
		tediId: OWNER,
		tediScopes: ["mcp:skills"],
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
	} as BaseContext;
}

const skillsClient = (context: BaseContext = ownerContext()) =>
	createRouterClient(skillsContractRouter, { context });

beforeEach(() => {
	vi.clearAllMocks();
	mocks.getSkillSchedule.mockResolvedValue(STORED_SCHEDULE);
	mocks.upsertSkillSchedule.mockResolvedValue(STORED_SCHEDULE);
	mocks.deleteSkillSchedule.mockResolvedValue(undefined);
});
afterEach(() => {
	vi.restoreAllMocks();
});

async function humanContext(role: string, status = "active") {
	const core = await migratedCoreFixture();
	await seedCoreOrganizations(core.db, ORG_ID);
	await core.engine.query(
		"INSERT INTO organization_members (id, organization_id, user_id, email, role, status) VALUES ('membership-1', $1, 'human-1', 'person@example.test', $2, $3)",
		[ORG_ID, role, status],
	);
	await core.engine.exec(signInIdentities({ "human-1": "subject-1" }));
	return {
		core,
		context: userContext({
			env: { ENVIRONMENT: "test" } as never,
			db: core.db,
			sub: "subject-1",
			userId: "human-1",
			permissions: ["tedis:update"],
			roles: [role],
		}),
	};
}

function useSkill(initial: SkillEntry) {
	let current = initial;
	mocks.getSkillEntry.mockImplementation(async () => current);
	mocks.updateSkillEntry.mockImplementation(
		async (_db: unknown, _id: string, patch: Partial<SkillEntry>) => {
			current = { ...current, ...patch } as SkillEntry;
		},
	);
}

function expectScheduleSaved(fields: Record<string, unknown>) {
	expect(mocks.upsertSkillSchedule).toHaveBeenCalledWith(
		expect.anything(),
		expect.objectContaining(fields),
	);
}

function expectNoWrite() {
	expect(mocks.updateSkillEntry).not.toHaveBeenCalled();
	expect(mocks.upsertSkillSchedule).not.toHaveBeenCalled();
}

const EDIT = {
	id: "skill-1",
	content: SCHEDULED_DOC.replace("Version 1.", "Version 2."),
	files: { "scripts/workflow.ts": "export default { version: 2 }" },
	revisionReasoning: "Fix the ingest parser.",
	validate: "skip" as const,
};

describe("skills.improve keeps a scheduled skill running", () => {
	it.each([
		["with cron", SCHEDULED_DOC],
		[
			"without cron",
			SCHEDULED_DOC.replace('cron: "0 2 * * *"', "enabled: false"),
		],
	])(
		"removes a manifest schedule %s and its timer without rewriting the workflow",
		async (_label, content) => {
			useSkill(skillFixture({ content, files: RUN_FILES }));
			const h = await humanContext("owner");
			const remove = () =>
				skillsClient(h.context).removeSchedule({ id: "skill-1" });
			expect(await remove()).toEqual({ skillId: "skill-1", removed: true });
			const updated = await mocks.getSkillEntry();
			expect(updated.files).toEqual(RUN_FILES);
			expect(updated.revision).toBe(8);
			expect(updated.content).toBe(
				"---\nname: nightly-ingest\ncapabilities: {}\n---\n# Nightly ingest\n\nVersion 1.",
			);
			expect(mocks.deleteSkillSchedule).toHaveBeenCalledWith(
				h.context.db,
				"skill-1",
				ORG_ID,
			);
			mocks.getSkillSchedule.mockResolvedValue(undefined);
			expect(await remove()).toEqual({ skillId: "skill-1", removed: false });
			expect((await mocks.getSkillEntry()).revision).toBe(8);
		},
	);

	it("refuses schedule removal by a member", async () => {
		useSkill(skillFixture());
		await expect(
			skillsClient((await humanContext("member")).context).removeSchedule({
				id: "skill-1",
			}),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.updateSkillEntry).not.toHaveBeenCalled();
		expect(mocks.deleteSkillSchedule).not.toHaveBeenCalled();
	});

	it.each(["error", "warn", "skip"] as const)(
		"refuses a second SKILL.md among the files with validate: %s",
		async (validate) => {
			useSkill(skillFixture());
			const files = { ...RUN_FILES, "SKILL.md": SCHEDULED_DOC };
			await expect(
				skillsClient().improve({ ...EDIT, files, validate }),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			await expect(
				skillsClient().record({
					title: "Second copy",
					content: "# Second copy",
					files,
					validate,
				}),
			).rejects.toMatchObject({ code: "BAD_REQUEST" });
			expectNoWrite();
		},
	);

	it("gives a skill its first schedule for an owner, and refuses a member and a tedi", async () => {
		useSkill(
			skillFixture({
				content: "---\nname: nightly-ingest\n---\n# Nightly ingest",
				files: RUN_FILES,
			}),
		);
		mocks.getSkillSchedule.mockResolvedValue(undefined);
		const runsAt = {
			timeZone: "Europe/Berlin",
			times: ["09:00"],
			days: [1],
			startDate: "2026-04-13",
		};
		vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-03-28T08:00:00Z"));
		const add = (context: BaseContext) =>
			skillsClient(context).updateSchedule({
				id: "skill-1",
				cron: "0 8 * * 1",
				runsAt,
			});
		await expect(
			add((await humanContext("member")).context),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		await expect(add(ownerContext())).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
		expectNoWrite();

		mocks.upsertSkillSchedule.mockImplementation(async (_db, row) => {
			mocks.getSkillSchedule.mockResolvedValue({ ...STORED_SCHEDULE, ...row });
		});
		expect(await add((await humanContext("owner")).context)).toMatchObject({
			changed: true,
			cron: "0 8 * * 1",
			scheduleEnabled: true,
			runsAt,
		});
		expectScheduleSaved({
			skillId: "skill-1",
			cron: "0 8 * * 1",
			enabled: true,
			nextFireAt: "2026-04-13T07:00:00.000Z",
		});
		expect((await mocks.getSkillEntry()).scheduleSignInAuthor).toEqual({
			userId: "subject-1",
			tediId: OWNER,
			revision: 8,
		});
	});

	it.each(["draft", "active", "proven"] as const)(
		"keeps a %s improvement copy off the schedule",
		async (lifecycleState) => {
			const copy = skillFixture({
				lifecycleState,
				tags: ["workflow-improvement"],
				sourceSkillId: "canonical",
			});
			await syncSkillScheduleProjection(ownerContext(), copy, {
				...STORED_SCHEDULE,
				executionKind: "deterministic",
			});
			expect(mocks.upsertSkillSchedule).not.toHaveBeenCalled();
		},
	);

	it.each([
		["active", true],
		["proven", true],
		["draft", false],
	] as const)(
		"an edit of a %s skill keeps its lifecycle, bumps the revision and saves the schedule enabled=%s",
		async (lifecycleState, enabled) => {
			useSkill(skillFixture({ lifecycleState }));
			const { entry } = await skillsClient().improve(EDIT);

			expect(entry).toMatchObject({ lifecycleState, revision: 8 });
			const patch = mocks.updateSkillEntry.mock.calls[0]![2];
			expect(patch).not.toHaveProperty("lifecycleState");
			expect(mocks.deleteSkillSchedule).not.toHaveBeenCalled();
			expectScheduleSaved({
				skillId: "skill-1",
				cron: "0 2 * * *",
				enabled,
				// The pending fire time survives the edit.
				nextFireAt: STORED_SCHEDULE.nextFireAt,
			});
		},
	);

	it("migrates a stored UTC fire when an edit declares local slots without changing cron", async () => {
		vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-25T18:00:00Z"));
		useSkill(skillFixture());
		mocks.getSkillSchedule.mockResolvedValue({
			...STORED_SCHEDULE,
			nextFireAt: "2026-11-26T02:00:00.000Z",
		});
		await skillsClient().improve({
			...EDIT,
			content: EDIT.content.replace(
				"capabilities:",
				'runsAt: {timeZone: Europe/Berlin, times: ["09:00"]}\ncapabilities:',
			),
		});
		expectScheduleSaved({
			cron: "0 2 * * *",
			nextFireAt: "2026-11-26T08:00:00.000Z",
		});
	});

	it("a new draft still gets no schedule", async () => {
		mocks.getSkillSchedule.mockResolvedValue(undefined);
		useSkill(skillFixture({ lifecycleState: "draft", successCount: 0 }));
		await skillsClient().improve(EDIT);

		expect(mocks.upsertSkillSchedule).not.toHaveBeenCalled();
		expect(mocks.deleteSkillSchedule).toHaveBeenCalledWith(
			expect.anything(),
			"skill-1",
		);
	});

	it("an edit with an invalid schedule is rejected and nothing changes", async () => {
		useSkill(skillFixture());
		await expect(
			skillsClient().improve({
				...EDIT,
				content: SCHEDULED_DOC.replace(
					'cron: "0 2 * * *"',
					'cron: "0 2 * * *"\n    timezone: Europe/Berlin',
				),
			}),
		).rejects.toThrow(/schedule validation failed/i);
		expectNoWrite();
		expect(mocks.deleteSkillSchedule).not.toHaveBeenCalled();
	});
});

const REACTIVATE = {
	id: "skill-1",
	lifecycleState: "active" as const,
	force: true,
	revisionReasoning:
		"Owner reviewed the repaired gateway and turned the skill back on.",
};

describe("skills.improve draft reactivation is a human owner/admin decision", () => {
	beforeEach(() => {
		const draft = { lifecycleState: "draft", failureCount: 4 } as const;
		useSkill(skillFixture({ ...draft, files: RUN_FILES }));
		const paused = { ...STORED_SCHEDULE, enabled: false };
		mocks.getSkillSchedule.mockResolvedValue(paused);
	});

	it.each(["owner", "admin"])(
		"allows an active %s and resumes the paused schedule",
		async (role) => {
			const { entry } = await skillsClient(
				(await humanContext(role)).context,
			).improve(REACTIVATE);
			expect(entry).toMatchObject({
				lifecycleState: "active",
				revision: 8,
				failureCount: 4,
			});
			expect(mocks.updateSkillEntry).toHaveBeenCalledWith(
				expect.anything(),
				"skill-1",
				expect.objectContaining({
					lifecycleState: "active",
					revisionReasoning: REACTIVATE.revisionReasoning,
				}),
				{
					organizationId: ORG_ID,
					expectedRevision: 7,
					force: true,
					forceAuthority: { kind: "operator" },
				},
			);
			expectScheduleSaved({
				enabled: true,
				cron: STORED_SCHEDULE.cron,
				nextFireAt: STORED_SCHEDULE.nextFireAt,
			});
		},
	);

	it.each([
		[
			"a persisted member",
			async () => (await humanContext("member", "active")).context,
		],
		[
			"a suspended owner",
			async () => (await humanContext("owner", "suspended")).context,
		],
		["the owning tedi over a service binding", ownerContext],
		["a tedi", () => ({ ...ownerContext(), authType: "tedi" as const })],
		["an API key", () => apiKeyContext({ scopes: ["mcp:skills"] })],
		[
			"a human forwarded for a tedi",
			async () => ({ ...(await humanContext("owner")).context, tediId: OWNER }),
		],
		[
			"a human forwarded for an external agent",
			async () => ({
				...(await humanContext("owner")).context,
				externalAgentPrincipalId: "external-agent",
			}),
		],
	])("refuses forced reactivation by %s", async (_who, context) => {
		await expect(
			skillsClient(await context()).improve(REACTIVATE),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expectNoWrite();
	});

	it("refuses agent activation without force too", async () => {
		await expect(
			skillsClient().improve({ ...REACTIVATE, force: false }),
		).rejects.toMatchObject({ code: "FORBIDDEN" });
		expect(mocks.updateSkillEntry).not.toHaveBeenCalled();
	});
});

/** Backs the skill and schedule queries with real rows in `h.core`. */
async function useStoredSkill(scheduleEnabled = true) {
	const h = await humanContext("owner");
	await h.core.engine.exec(`
		INSERT INTO policy_packs (id, organization_id, name, slug, scope, target, status, version, published_at, published_by, definition)
		VALUES ('policy-1', 'org-1', 'Policy', 'policy', 'organization', 'shared', 'active', 1, '2026-01-01T00:00:00Z', 'operator', '{"paceLayerPolicy":{"differentiation":{"evalRequired":false}}}');
		INSERT INTO tedis (id, organization_id, policy_pack_id, name, slug, status, scope)
		VALUES ('tedi-owner', 'org-1', 'policy-1', 'owner', 'owner', 'active', 'organization');
		INSERT INTO apps (id, organization_id, name, slug, metadata)
		VALUES ('gateway', 'org-1', 'Gateway', 'example-unified', '{"mcpConfig":{"authMode":"authenticated","codeMode":true,"aggregateTedis":[{"slug":"owner","surface":"full"}]}}');
	`);
	await h.core.pg
		.insert(skillEntries)
		.values(skillFixture({ lifecycleState: "active", files: RUN_FILES }));
	await h.core.pg
		.insert(skillSchedules)
		.values({ ...STORED_SCHEDULE, enabled: scheduleEnabled });
	const lookups = await vi.importActual<
		typeof import("@tedix/db/queries/cognitive/skill-lookups")
	>("@tedix/db/queries/cognitive/skill-lookups");
	const crud = await vi.importActual<
		typeof import("@tedix/db/queries/cognitive/skill-crud")
	>("@tedix/db/queries/cognitive/skill-crud");
	mocks.getSkillEntry.mockImplementation(lookups.getSkillEntry);
	mocks.updateSkillEntry.mockImplementation(crud.updateSkillEntry);
	const reads = await vi.importActual<
		typeof import("@tedix/db/queries/skill-schedules/reads")
	>("@tedix/db/queries/skill-schedules/reads");
	const lifecycle = await vi.importActual<
		typeof import("@tedix/db/queries/skill-schedules/lifecycle")
	>("@tedix/db/queries/skill-schedules/lifecycle");
	mocks.getSkillSchedule.mockImplementation(reads.getSkillSchedule);
	mocks.upsertSkillSchedule.mockImplementation(lifecycle.upsertSkillSchedule);
	mocks.pauseSkillSchedule.mockImplementation(lifecycle.pauseSkillSchedule);
	return {
		h,
		client: skillsClient(h.context),
		entry: (id = "skill-1") => lookups.getSkillEntry(h.context.db, id, ORG_ID),
		schedule: () => reads.getSkillSchedule(h.context.db, "skill-1", ORG_ID),
	};
}

it("schedules a newly activated instructions skill on Mondays and returns its tedi's answer", async () => {
	const { h, client, entry } = await useStoredSkill();
	const instructions =
		"Sum 30, 12 and 5. Report the total and what remains from 50.";
	const edited = `${instructions} Give both answers as numbers.`;
	const { entry: draft } = await client.record({
		title: "Monday answer",
		description: instructions,
		content: `---\nname: monday-answer\ndescription: ${JSON.stringify(instructions)}\n---\n\n${instructions}\n`,
		lifecycleState: "draft",
	});
	await client.improve({ id: draft.id, lifecycleState: "active", force: true });
	const runsAt = { timeZone: "Europe/Berlin", times: ["09:00"], days: [1] };
	await expect(
		client.updateSchedule({
			id: draft.id,
			tediId: OWNER,
			cron: "0 8 * * 1",
			runsAt,
			createOnly: true,
			// Saved paused, so it can be tried once before it repeats.
			enabled: false,
		}),
	).resolves.toMatchObject({ scheduleEnabled: false, runsAt });
	expect(
		await mocks.getSkillSchedule(h.context.db, draft.id, ORG_ID),
	).toMatchObject({ enabled: false });
	expect(await entry(draft.id)).toMatchObject({ tediId: OWNER, files: null });
	const { schedules } = await client.listWorkflowSchedules({
		skillId: draft.id,
	});
	expect(schedules[0]).toMatchObject({ tediId: OWNER, runsAt });
	const ask = vi.fn(async () => ({ text: "47 and 3" }));
	const fetch = vi.fn(async (_url: string, init: RequestInit) => {
		const dispatch = JSON.parse(String(init.body));
		expect(dispatch).toMatchObject({
			skillId: draft.id,
			tediId: OWNER,
			capabilityManifest: {
				network: false,
				mcp: {},
				reason: { enabled: true, maxCalls: 1 },
				schedule: { executionKind: "inference", followInstructions: true },
			},
		});
		const workflow = runInNewContext(
			dispatch.workflowSource.replace(
				"export default",
				"globalThis.workflow =",
			) + "\nworkflow;",
		);
		expect(await workflow.eligibility()).toMatchObject({ status: "eligible" });
		expect(
			await workflow.run(
				{ payload: dispatch.params },
				{
					// Cloudflare refuses a step whose retries have no delay.
					do: (_name: string, options: unknown, run: () => unknown) => {
						expect(options).toHaveProperty("retries.delay");
						return run();
					},
				},
				{ REASON: { ask } },
			),
		).toMatchObject({
			summary: "47 and 3",
			backgroundOutcome: { classification: "observation" },
		});
		const runId =
			dispatch.createdBy === "schedule" ? "monday-timer" : "monday-run";
		return Response.json({
			runId,
			workflowInstanceId: runId,
			status: "queued",
		});
	});
	const env = {
		...h.context.env,
		SKILL_RUNTIME: { fetch } as unknown as Fetcher,
	};
	const runClient = skillsClient({ ...h.context, env });
	const runNow = (idempotencyKey: string) =>
		runClient.runWorkflow({
			skillId: draft.id,
			tediId: OWNER,
			params: {},
			idempotencyKey,
			confirmDestructive: false,
		});
	await expect(runNow("before-edit")).resolves.toMatchObject({
		runId: "monday-run",
	});
	const scheduled = await entry(draft.id);
	await client.improve({
		id: draft.id,
		expectedRevision: scheduled!.revision,
		content: scheduled!.content!.replace(`\n${instructions}`, `\n${edited}`),
	});
	await expect(runNow("after-edit")).resolves.toMatchObject({
		runId: "monday-run",
	});
	expect(
		await mocks.getSkillSchedule(h.context.db, draft.id, ORG_ID),
	).toMatchObject({ enabled: false });
	await expect(client.resumeSchedule({ id: draft.id })).resolves.toMatchObject({
		scheduleEnabled: true,
	});
	const schedule = await mocks.getSkillSchedule(h.context.db, draft.id, ORG_ID);
	await expect(
		admitScheduledRun(env, h.context.db, schedule, {
			observedAt: schedule.nextFireAt,
			scheduledTime: Date.parse(schedule.nextFireAt),
			idempotencyKey: "timer",
			budgetProbe: async () => ({ exhausted: false }),
		}),
	).resolves.toMatchObject({ status: "dispatched", runId: "monday-timer" });
	expect(ask.mock.calls).toEqual([
		[expect.objectContaining({ prompt: instructions })],
		[expect.objectContaining({ prompt: edited })],
		[expect.objectContaining({ prompt: edited })],
	]);
});

it("blocks turning on, scheduling, and running written instructions without a shared gateway entry", async () => {
	const { h, client, entry } = await useStoredSkill();
	const instructions = "Return the words 'proof complete'.";
	const { entry: draft } = await client.record({
		tediId: OWNER,
		title: "Written proof",
		content: instructions,
	});
	await h.core.engine.exec(`
		UPDATE apps SET metadata = metadata #- '{mcpConfig,aggregateTedis}' WHERE id = 'gateway';
	`);
	const repair = {
		code: "BAD_REQUEST",
		message: expect.stringContaining("select “Full tools”"),
	};
	await expect(
		client.improve({ id: draft.id, lifecycleState: "active", force: true }),
	).rejects.toMatchObject(repair);
	expect(await entry(draft.id)).toMatchObject({ lifecycleState: "draft" });
	const writtenSchedule = `---
capabilities:
  schedule:
    cron: "0 8 * * 1"
    executionKind: inference
    followInstructions: true
---
${instructions}`;
	// An older active skill remains editable, but its new schedule cannot be saved.
	await h.core.pg.insert(skillEntries).values(
		skillFixture({
			id: "old-written",
			slug: "old-written",
			lifecycleState: "active",
			files: null,
			content: instructions,
		}),
	);
	await expect(
		client.updateSchedule({ id: "old-written", cron: "0 8 * * 1" }),
	).rejects.toMatchObject(repair);
	await h.core.pg.insert(skillEntries).values(
		skillFixture({
			id: "scheduled-written",
			slug: "scheduled-written",
			lifecycleState: "active",
			files: null,
			content: writtenSchedule,
		}),
	);
	const fetch = vi.fn();
	const env = {
		...h.context.env,
		SKILL_RUNTIME: { fetch } as unknown as Fetcher,
	};
	await expect(
		skillsClient({ ...h.context, env }).runWorkflow({
			skillId: "scheduled-written",
			tediId: OWNER,
		}),
	).rejects.toMatchObject(repair);
	await expect(
		admitScheduledRun(
			env,
			h.context.db,
			{
				...STORED_SCHEDULE,
				skillId: "scheduled-written",
				cron: "0 8 * * 1",
			},
			{
				observedAt: STORED_SCHEDULE.nextFireAt,
				scheduledTime: Date.parse(STORED_SCHEDULE.nextFireAt),
				idempotencyKey: "missing-gateway",
				budgetProbe: async () => ({ exhausted: false }),
			},
		),
	).rejects.toThrow("select “Full tools”");

	await h.core.engine.exec(`
		UPDATE organization_members SET role = 'member' WHERE id = 'membership-1';
		UPDATE tedis SET scope = 'personal', owner_user_id = 'human-1' WHERE id = 'tedi-owner';
	`);
	const member = userContext({
		db: h.context.db,
		env,
		sub: "subject-1",
		userId: "human-1",
		permissions: ["tedis:update"],
		roles: ["member"],
	});
	await expect(
		skillsClient(member).runWorkflow({
			skillId: "scheduled-written",
			tediId: OWNER,
		}),
	).rejects.toMatchObject({
		code: "BAD_REQUEST",
		message: expect.stringContaining("Choose a shared agent"),
	});
	expect(fetch).not.toHaveBeenCalled();
});

it("edits instructions and offers a changed scheduled bundle as another version of the same skill", async () => {
	const { client, entry, schedule } = await useStoredSkill();
	const edited = SCHEDULED_DOC.replace("Version 1.", "Edited instructions.");
	await expect(
		client.improve({ id: "skill-1", expectedRevision: 7, content: edited }),
	).resolves.toMatchObject({
		entry: { id: "skill-1", revision: 8, content: edited, files: RUN_FILES },
	});

	const bundle = {
		title: "Nightly ingest",
		description: "Load data for the next day.",
		content: edited.replace("Edited instructions.", "Imported instructions."),
		files: { ...RUN_FILES, "references/notes.md": "New notes" },
	};
	await expect(client.record(bundle)).rejects.toMatchObject({
		code: "CONFLICT",
		data: {
			code: "SKILL_ALREADY_EXISTS",
			id: "skill-1",
			title: "Nightly ingest",
			revision: 8,
		},
	});
	expect(await entry()).toMatchObject({ revision: 8, content: edited });
	await expect(
		client.improve({ id: "skill-1", expectedRevision: 7, ...bundle }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	await expect(
		client.improve({ id: "skill-1", expectedRevision: 8, ...bundle }),
	).resolves.toMatchObject({
		entry: { id: "skill-1", revision: 9, lifecycleState: "active", ...bundle },
	});
	expect(await schedule()).toMatchObject({ enabled: true, tediId: OWNER });
});

it("keeps unrun written versions through an edit, a bundle replacement, and a restore", async () => {
	const { h, client } = await useStoredSkill();
	const id = "written-skill";
	const original = "# Filing receipts\n\nKeep the original receipt.";
	const edited = "# Filing receipts\n\nSort by date.";
	const imported = "# Filing receipts\n\nSort by vendor.";
	const originalFiles = { "references/filing.md": "Use the receipts folder." };
	const importedFiles = { "references/vendors.md": "Use the vendor folder." };
	await h.core.pg.insert(skillEntries).values(
		skillFixture({
			id,
			slug: "filing-receipts",
			title: "Filing receipts",
			tediId: null,
			content: original,
			files: originalFiles,
			revision: 1,
		}),
	);
	await client.improve({ id, expectedRevision: 1, content: edited });
	await client.improve({
		id,
		expectedRevision: 2,
		content: imported,
		files: importedFiles,
	});
	const list = () => client.listWorkflowRevisions({ skillId: id });
	const source = (revision: number) =>
		client.getSavedVersion({ skillId: id, revision });
	expect(await list()).toMatchObject({
		revisions: [],
		savedVersions: [{ revision: 2 }, { revision: 1 }],
	});
	expect(await source(1)).toEqual({ content: original, files: originalFiles });
	expect(await source(2)).toEqual({ content: edited, files: originalFiles });
	expect(await client.get({ id })).toMatchObject({
		entry: { revision: 3, content: imported },
	});
	await expect(
		client.restoreSavedVersion({ id, revision: 1, expectedRevision: 2 }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	await expect(
		client.restoreSavedVersion({ id, revision: 1, expectedRevision: 3 }),
	).resolves.toMatchObject({
		entry: { revision: 4, content: original, files: originalFiles },
	});
	expect(await source(3)).toEqual({ content: imported, files: importedFiles });
	expect((await list()).savedVersions.map(({ revision }) => revision)).toEqual([
		3, 2, 1,
	]);
	await expect(
		skillsClient({ ...h.context, organizationId: "other-org" }).getSavedVersion(
			{ skillId: id, revision: 1 },
		),
	).rejects.toMatchObject({ code: "NOT_FOUND" });
});

it("converts an existing schedule without changing its UTC cron and reads the saved local slots", async () => {
	const { client, schedule } = await useStoredSkill();
	vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-10-24T08:00:00Z"));
	const runsAt = {
		timeZone: "Europe/Berlin",
		times: ["09:00"],
		days: [1, 2, 3, 4, 5],
	};
	const nextFireAt = "2026-10-26T08:00:00.000Z";

	await expect(
		client.updateSchedule({ id: "skill-1", runsAt }),
	).resolves.toMatchObject({
		changed: true,
		cron: STORED_SCHEDULE.cron,
		runsAt,
		nextFireAt,
	});
	expect(await schedule()).toMatchObject({ nextFireAt });
	const listed = await client.listWorkflowSchedules({ skillId: "skill-1" });
	expect(listed.schedules).toMatchObject([{ runsAt, nextFireAt }]);
	await expect(
		client.updateSchedule({ id: "skill-1", runsAt }),
	).resolves.toMatchObject({
		changed: false,
		nextFireAt,
	});
	// A cron alone would be saved but never change when the skill runs.
	await expect(
		client.updateSchedule({ id: "skill-1", cron: "0 17 * * *" }),
	).rejects.toThrow("Give runsAt");
	expect(await schedule()).toMatchObject({ nextFireAt });
});

it("lists the paused tedi on a skill schedule without turning the schedule off", async () => {
	const { client, h } = await useStoredSkill();
	await h.core.engine.exec(`
		UPDATE tedis SET status = 'paused', display_name = 'My Tedi'
		WHERE id = 'tedi-owner' AND organization_id = 'org-1';
	`);
	const listed = await client.listWorkflowSchedules({ skillId: "skill-1" });
	expect(listed.schedules).toMatchObject([
		{ enabled: true, pausedTediName: "My Tedi" },
	]);
});

it("stores report delivery as a JSON object and preserves it when pausing", async () => {
	const { client, schedule, h } = await useStoredSkill();
	const workspaceId = "00000000-0000-4000-8000-000000000001";
	const reportDelivery = { workspaceId, recipientIds: ["human-1"] };
	const setDelivery = () =>
		client.updateSchedule({ id: "skill-1", reportDelivery });
	await expect(
		skillsClient({ ...ownerContext(), db: h.context.db }).updateSchedule({
			id: "skill-1",
			reportDelivery,
		}),
	).rejects.toMatchObject({ code: "FORBIDDEN" });
	mocks.workspaceRole
		.mockResolvedValueOnce("build")
		.mockResolvedValueOnce("view");
	await expect(setDelivery()).rejects.toMatchObject({ code: "FORBIDDEN" });
	mocks.workspaceRole.mockResolvedValue("build");
	await expect(
		client.updateSchedule({
			id: "skill-1",
			reportDelivery: { workspaceId, recipientIds: ["missing-user"] },
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	expect((await schedule())?.reportDelivery).toBeNull();
	await expect(setDelivery()).resolves.toMatchObject({ changed: true });
	const authorized = { ...reportDelivery, authorizedBy: "human-1" };
	expect((await schedule())?.reportDelivery).toMatchObject(authorized);
	const { rows } = await h.core.engine.query(
		"SELECT jsonb_typeof(report_delivery) AS type FROM skill_schedules WHERE skill_id = 'skill-1'",
	);
	expect(rows).toEqual([{ type: "object" }]);
	await client.updateSchedule({ id: "skill-1", enabled: false });
	expect(await schedule()).toMatchObject({
		enabled: false,
		reportDelivery: authorized,
	});
});

type StoredSkill = Awaited<ReturnType<typeof useStoredSkill>>;
const acknowledgeUsedBy = [`schedule:${STORED_SCHEDULE.id}`];

/** Archived skills keep their row, stop the timer and come back on request. */
async function expectArchivedThenRecover(
	{ h, client, entry, schedule }: StoredSkill,
	{ legacy = false, fullRestore = false } = {},
) {
	const archived = await entry();
	expect(archived).toMatchObject({ lifecycleState: "archived", revision: 8 });
	expect(archived?.content).toContain("enabled: false");
	expect((await schedule())?.enabled).toBe(false);
	if (legacy)
		await h.core.engine.query(
			"UPDATE skill_entries SET content = $1 WHERE id = 'skill-1'",
			[SCHEDULED_DOC],
		);
	if (fullRestore) {
		await client.restore({ id: "skill-1" });
		expect(await entry()).toMatchObject({
			content: SCHEDULED_DOC,
			archivedFrom: null,
			paceLayer: "differentiation",
		});
	} else
		await client.improve({
			id: "skill-1",
			lifecycleState: "active",
			...(legacy ? { content: SCHEDULED_DOC } : {}),
			force: true,
			validate: "skip",
		});
	expect((await entry())?.lifecycleState).toBe("active");
	expect((await schedule())?.enabled).toBe(fullRestore);
}

const ARCHIVE_ACTIONS = {
	improve: ({ client }: StoredSkill) =>
		client.improve({
			id: "skill-1",
			lifecycleState: "archived",
			// Its own schedule is a user; archiving names what will stop.
			acknowledgeUsedBy,
			validate: "skip",
		}),
	rejectWorkshop: ({ client }: StoredSkill) =>
		client.rejectWorkshop({ id: "skill-1", reason: "Keep the original" }),
	archive: ({ client }: StoredSkill) =>
		client.archive({ id: "skill-1", acknowledgeUsedBy }),
	archiveMany: async ({ h, client, entry }: StoredSkill) => {
		const second = { id: "skill-2", slug: "second", content: "# 2", files: {} };
		await h.core.pg.insert(skillEntries).values(skillFixture(second));
		await client.archiveMany({
			skills: [{ id: "skill-1", acknowledgeUsedBy }, { id: "skill-2" }],
		});
		expect((await entry("skill-2"))?.lifecycleState).toBe("archived");
	},
};

describe("archive persistence through skill actions", () => {
	it("requires separate acknowledgements for reporters with the same machine name", async () => {
		const { h, client, entry } = await useStoredSkill(false);
		const now = new Date().toISOString();
		await h.core.pg.insert(dispatcherHealthReports).values(
			["reporter-a", "reporter-b"].map((reporterId) => ({
				orgId: ORG_ID,
				reporterId,
				machineName: "shared-machine",
				executor: "test",
				lane: "test",
				running: true,
				observedAt: now,
				reportedAt: now,
				rulesSkillId: "skill-1",
			})),
		);

		await expect(client.archive({ id: "skill-1" })).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringMatching(
				/(?=.*"runner:reporter-a")(?=.*"runner:reporter-b")/,
			),
		});
		await expect(
			client.archive({
				id: "skill-1",
				acknowledgeUsedBy: ["runner:reporter-a"],
			}),
		).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining('["runner:reporter-b"]'),
		});
		expect((await entry())?.lifecycleState).toBe("active");
	});

	it("archives and restores a skill whose tool is gone, keeping its text and tool list", async () => {
		const { h, client, entry } = await useStoredSkill();
		const content = SCHEDULED_DOC.replace(
			"capabilities:",
			"metadata:\n  io.modelcontextprotocol/tools: [removed_tool, present_tool]\ncapabilities:",
		);
		await h.core.engine.query(
			"INSERT INTO apps (id, organization_id, name, slug) VALUES ('app-1', $1, 'App', 'app-one')",
			[ORG_ID],
		);
		await h.core.engine.query(
			"INSERT INTO app_tools (id, app_id, tool_id, title, tool_type_id) VALUES ('tool-1', 'app-1', 'present_tool', 'Present', 'mcp')",
		);
		await h.core.engine.query(
			"UPDATE skill_entries SET content = $1, app_id = 'app-1', tool_ids = '[\"saved-tool\"]' WHERE id = 'skill-1'",
			[content],
		);

		await client.archive({ id: "skill-1", acknowledgeUsedBy });
		expect(await entry()).toMatchObject({
			lifecycleState: "archived",
			toolIds: ["saved-tool"],
		});
		const { warnings } = await client.restore({ id: "skill-1" });
		expect(warnings).toContainEqual(
			expect.objectContaining({ missingTools: ["removed_tool"] }),
		);
		expect(await entry()).toMatchObject({
			lifecycleState: "active",
			content,
			toolIds: ["saved-tool"],
			archivedFrom: null,
		});
	});

	it.each([
		{ action: "improve", legacy: false },
		{ action: "rejectWorkshop", legacy: false },
		{ action: "improve", legacy: true },
		{ action: "archive", legacy: false },
		{ action: "archiveMany", legacy: false },
	] as const)(
		"$action preserves archive safety and schedule policy (legacy manifest: $legacy)",
		async ({ action, legacy }) => {
			const stored = await useStoredSkill();
			await ARCHIVE_ACTIONS[action](stored);
			await expectArchivedThenRecover(stored, {
				legacy,
				fullRestore: action === "archive" || action === "archiveMany",
			});
		},
	);
});

it.each([
	["pause", pauseFactoryProcedure],
	["resume", resumeFactoryProcedure],
] as const)(
	"rejects a factory %s when the lane manifest lacks cron",
	async (_action, procedure) => {
		useSkill(
			skillFixture({
				content: SCHEDULED_DOC.replace('cron: "0 2 * * *"', "enabled: false"),
			}),
		);
		mocks.listFactoryHealth.mockResolvedValue([
			{ slug: "nightly-ingest", skillId: "skill-1" },
		]);
		const client = createRouterClient(
			{ control: procedure },
			{ context: (await humanContext("owner")).context },
		);
		await expect(
			client.control({ factory: "nightly-ingest" }),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			data: { code: "SKILL_SCHEDULE_MANIFEST_INVALID", skillId: "skill-1" },
		});
		expectNoWrite();
	},
);

describe("factory archive stops its skill unless something else still uses it", () => {
	async function archiveFactory(
		variant: "paused" | "active" | "shared" | "runner",
	) {
		const stored = await useStoredSkill(variant === "active");
		const db = stored.h.core.pg;
		const project = {
			id: "factory-project",
			orgId: ORG_ID,
			key: "FACTORY",
			name: "Nightly ingest",
			createdAt: new Date().toISOString(),
			metadata: {
				factory: { slug: "nightly-ingest", skillId: "skill-1" },
			},
		};
		await db.insert(projects).values(project);
		const health = { slug: "nightly-ingest", skillId: "skill-1" };
		mocks.listFactoryHealth.mockResolvedValue([
			{ ...health, projectId: "delivery-project" },
		]);
		if (variant === "shared")
			await db
				.insert(projects)
				.values({ ...project, id: "other-factory", key: "OTHER" });
		if (variant === "runner")
			await db.insert(dispatcherHealthReports).values({
				orgId: ORG_ID,
				reporterId: "test-machine",
				machineName: "test-machine",
				executor: "test",
				lane: "test",
				running: true,
				observedAt: project.createdAt,
				reportedAt: project.createdAt,
				rulesSkillId: "skill-1",
			});
		const call = createRouterClient(
			{ archive: archiveFactoryProcedure },
			{ context: stored.h.context },
		).archive({ factory: "nightly-ingest" });
		return { stored, call };
	}

	it.each(["paused", "active"] as const)(
		"archives a %s factory skill and pauses its schedule",
		async (variant) => {
			const { stored, call } = await archiveFactory(variant);
			expect(await call).toMatchObject({
				action: "archived",
				scheduleEnabled: false,
				nextFireAt: null,
			});
			await expectArchivedThenRecover(stored);
		},
	);

	it.each([
		["shared", '["factory:factory-project","factory:other-factory"]'],
		["runner", '["runner:test-machine"]'],
	] as const)("refuses while a %s user remains: %s", async (variant, users) => {
		const { stored, call } = await archiveFactory(variant);
		await expect(call).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining(users),
		});
		expect(mocks.updateSkillEntry).not.toHaveBeenCalled();
		expect(mocks.pauseSkillSchedule).not.toHaveBeenCalled();
		expect((await stored.entry())?.lifecycleState).toBe("active");
	});
});
