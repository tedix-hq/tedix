import { createRouterClient } from "@orpc/server";
import type { SkillEntry } from "@tedix/db/schema/cognitive";
import type { Tedi } from "@tedix/db/schema/tedis";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	getSkillEntry: vi.fn(),
	getTediByIdForOrganization: vi.fn(),
	getSkillSchedule: vi.fn(),
	listInFlightSkillRuns: vi.fn(),
	moveSkillToTedi: vi.fn(),
	transferWorkspaceSkillTediRoles: vi.fn(),
	getAppsByOrganization: vi.fn(),
	listActiveSkillPersonalResourceDelegations: vi.fn(),
	getMemberByUserId: vi.fn(),
}));

vi.mock("../../services/os-workspace-tedi-role", () => ({
	transferWorkspaceSkillTediRoles: mocks.transferWorkspaceSkillTediRoles,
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
vi.mock("@tedix/db/queries/tedi-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediByIdForOrganization: mocks.getTediByIdForOrganization,
}));
vi.mock("@tedix/db/queries/skill-schedules/reads", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/skill-schedules/reads")
	>()),
	getSkillSchedule: mocks.getSkillSchedule,
}));
vi.mock("@tedix/db/queries/skill-ownership", () => ({
	listInFlightSkillRuns: mocks.listInFlightSkillRuns,
	moveSkillToTedi: mocks.moveSkillToTedi,
}));
vi.mock("@tedix/db/queries/apps", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/apps")>()),
	getAppsByOrganization: mocks.getAppsByOrganization,
}));
vi.mock(
	"@tedix/db/queries/personal-resource-delegations",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("@tedix/db/queries/personal-resource-delegations")
		>()),
		listActiveSkillPersonalResourceDelegations:
			mocks.listActiveSkillPersonalResourceDelegations,
	}),
);
vi.mock("@tedix/db/queries/member-reads", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/member-reads")>()),
	getMemberByUserId: mocks.getMemberByUserId,
}));
import { skillsContractRouter } from "./cognitive";

const ORG = "org-1";
const OTHER_ORG = "org-2";
const SOURCE = "tedi-source";
const TARGET = "tedi-target";
const MOVE = { skillId: "skill-1", targetTediId: TARGET };
const WRITE = { ...MOVE, dryRun: false };

const SKILL = {
	id: MOVE.skillId,
	organizationId: ORG,
	tediId: SOURCE,
	title: "Account watcher",
	revision: 14,
} satisfies Partial<SkillEntry>;

function tedi(id: string, overrides: Partial<Tedi> = {}): Tedi {
	return {
		id,
		organizationId: ORG,
		name: id,
		slug: id,
		status: "active",
		...overrides,
	} satisfies Partial<Tedi>;
}

const SKILLS = [
	SKILL,
	{ ...SKILL, id: "foreign-skill", organizationId: OTHER_ORG },
];
const TEDIS = [
	tedi(SOURCE),
	tedi(TARGET),
	tedi("foreign-tedi", { organizationId: OTHER_ORG }),
];

const SCHEDULE = {
	id: "schedule-1",
	organizationId: ORG,
	skillId: MOVE.skillId,
	tediId: SOURCE,
	cron: "0 7 * * *",
	params: {},
	enabled: true,
	nextFireAt: "2026-10-26T07:00:00.000Z",
};

function context(overrides: Partial<BaseContext> = {}): BaseContext {
	return {
		authType: "apikey",
		apiKey: { id: "key-1", name: "operator", scopes: ["tedis:write"] },
		db: {} as BaseContext["db"],
		env: { ENVIRONMENT: "test" } as CloudflareEnv,
		headers: new Headers(),
		organizationId: ORG,
		rateLimiter: {
			limit: vi.fn(async () => ({ success: true })),
		} as unknown as RateLimit,
		url: new URL("https://api.tedix.test/rpc/skills"),
		user: undefined,
		...overrides,
	} as BaseContext;
}

const client = (ctx: BaseContext = context()) =>
	createRouterClient(skillsContractRouter, { context: ctx });

const serviceClient = (tediId: string, overrides: Partial<BaseContext> = {}) =>
	client(
		context({
			authType: "service-binding",
			apiKey: undefined,
			tediId,
			tediScopes: ["mcp:skills"],
			headers: new Headers({
				"X-Service-Binding": "true",
				"X-Tedix-Mcp-Tool-Id": "skills:moveToTedi",
			}),
			...overrides,
		}),
	);

function expectNoWrites() {
	expect(mocks.transferWorkspaceSkillTediRoles).not.toHaveBeenCalled();
	expect(mocks.moveSkillToTedi).not.toHaveBeenCalled();
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.getSkillEntry.mockImplementation(async (_db, id, orgId) =>
		SKILLS.find((skill) => skill.id === id && skill.organizationId === orgId),
	);
	mocks.getTediByIdForOrganization.mockImplementation(async (_db, id, orgId) =>
		TEDIS.find((tedi) => tedi.id === id && tedi.organizationId === orgId),
	);
	mocks.getSkillSchedule.mockResolvedValue(SCHEDULE);
	mocks.listInFlightSkillRuns.mockResolvedValue([]);
	mocks.getAppsByOrganization.mockResolvedValue([]);
	mocks.listActiveSkillPersonalResourceDelegations.mockResolvedValue([]);
	mocks.moveSkillToTedi.mockResolvedValue({
		moved: true,
		auditEventId: "audit-1",
		schedule: { ...SCHEDULE, tediId: TARGET },
	});
});

describe("skills.moveToTedi", () => {
	it("dry-runs by default and changes nothing", async () => {
		await expect(client().moveToTedi(MOVE)).resolves.toMatchObject({
			status: "ready",
			dryRun: true,
		});
		expectNoWrites();
	});

	it("blocks transfers to a paused tedi before writing", async () => {
		mocks.getTediByIdForOrganization.mockResolvedValueOnce(
			tedi(TARGET, { status: "paused" }),
		);

		await expect(client().moveToTedi(WRITE)).rejects.toThrow(
			/SKILL_MOVE_BLOCKED.*is paused/,
		);
		expectNoWrites();
	});

	it.each([
		["skill", { skillId: "foreign-skill" }],
		["target", { targetTediId: "foreign-tedi" }],
	])("does not expose a foreign %s to an operator", async (_record, input) => {
		await expect(
			client().moveToTedi({ ...WRITE, ...input }),
		).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expectNoWrites();
	});

	it("returns the move receipt and a request to restore the original owner", async () => {
		await expect(
			client().moveToTedi({
				...WRITE,
				reason: "cut over to the operator",
			}),
		).resolves.toMatchObject({
			status: "moved",
			auditEventId: "audit-1",
			schedule: {
				after: { tediId: TARGET },
			},
			rollback: {
				skillId: MOVE.skillId,
				targetTediId: SOURCE,
				dryRun: false,
			},
		});
		expect(mocks.moveSkillToTedi).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: ORG,
				skillId: MOVE.skillId,
				fromTediId: SOURCE,
				toTediId: TARGET,
				audit: expect.objectContaining({
					actorId: "key-1",
					actorType: "api_key",
					metadata: expect.objectContaining({
						reason: "cut over to the operator",
					}),
				}),
			}),
		);
	});

	it("reports a lost race as a conflict", async () => {
		mocks.moveSkillToTedi.mockResolvedValue({
			moved: false,
			auditEventId: null,
			schedule: SCHEDULE,
		});
		await expect(client().moveToTedi(WRITE)).rejects.toThrow(
			/SKILL_MOVE_CONFLICT/,
		);
	});

	describe("authority", () => {
		it.each([
			["the owner", SOURCE, ["mcp:skills"]],
			["an admin operator", "tedi-admin", ["mcp:skills", "mcp:settings.admin"]],
		])("lets %s transfer the skill", async (_actor, tediId, tediScopes) => {
			await expect(
				serviceClient(tediId, { tediScopes }).moveToTedi(WRITE),
			).resolves.toMatchObject({ status: "moved" });
		});

		it("refuses a tedi that does not own the skill", async () => {
			await expect(
				serviceClient("tedi-member-primary").moveToTedi(WRITE),
			).rejects.toThrow(/SKILL_MOVE_FORBIDDEN/);
			expectNoWrites();
		});

		const homeClient = () =>
			serviceClient("tedi-member-primary", { descopeUserId: "home-user" });

		it("audits an authorized Home transfer as the requesting user", async () => {
			mocks.getMemberByUserId.mockResolvedValue({
				role: "admin",
				status: "active",
			});
			await expect(homeClient().moveToTedi(WRITE)).resolves.toMatchObject({
				status: "moved",
			});
			expect(mocks.moveSkillToTedi).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					audit: expect.objectContaining({
						actorId: "home-user",
						actorType: "user",
					}),
				}),
			);
		});

		it("refuses a Home transfer for an ordinary member", async () => {
			mocks.getMemberByUserId.mockResolvedValue({
				role: "member",
				status: "active",
			});
			await expect(homeClient().moveToTedi(WRITE)).rejects.toThrow(
				/SKILL_MOVE_FORBIDDEN/,
			);
			expectNoWrites();
		});
	});
});
