import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";

const mocks = vi.hoisted(() => ({
	getSkillEntry: vi.fn(),
	getTediOrganizationId: vi.fn(),
	callSkillRuntime: vi.fn(),
	insertAuditEvent: vi.fn(),
	recordTediSubmissionStarted: vi.fn(),
	getSkillRun: vi.fn(),
}));
vi.mock("@tedix/db/queries/cognitive/skill-lookups", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/cognitive/skill-lookups")>()),
	getSkillEntry: mocks.getSkillEntry,
}));
vi.mock("@tedix/db/queries/tedi-reads", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/tedi-reads")>()),
	getTediOrganizationId: mocks.getTediOrganizationId,
}));
vi.mock("@tedix/db/queries/audit/write", () => ({
	insertAuditEvent: mocks.insertAuditEvent,
}));
vi.mock("@tedix/db/queries/member-reads", () => ({
	getMemberByUserId: vi.fn(async () => ({ status: "active", role: "owner" })),
}));
vi.mock("@tedix/db/queries/skill-runs/reports", async (load) => ({
	...(await load<typeof import("@tedix/db/queries/skill-runs/reports")>()),
	getSkillRun: mocks.getSkillRun,
}));
vi.mock("../../services/skill-runtime-client", () => ({
	callSkillRuntime: mocks.callSkillRuntime,
}));
vi.mock("../../kernel/runtime-submission-bridge", async (load) => ({
	...(await load<typeof import("../../kernel/runtime-submission-bridge")>()),
	recordTediSubmissionStarted: mocks.recordTediSubmissionStarted,
}));
import { skillsRunWorkflow } from "./cognitive-skill-runs/run-start";
import { executeOwnerSkillCertification } from "./kernel/owner-skill-certification";
import type { HomeToolWritePayload } from "./kernel/write-executor-owner-tool";

const request = {
	skillId: "skill-1",
	tediId: "tedi-1",
};
const certification = {
	...request,
	certification: true,
	expectedSkillRevision: 7,
};
const draft = {
	id: request.skillId,
	slug: "example",
	revision: 7,
	lifecycleState: "draft",
	content: "# Example",
	files: { "scripts/workflow.ts": "export default {}" },
};
const proposal = {
	...draft,
	sourceSkillId: "baseline-1",
	tags: ["workflow-improvement"],
};
const unattended = {
	authType: "service-binding",
	user: undefined,
	userRole: undefined,
	headers: new Headers({
		"X-Service-Binding": "true",
		"X-Tedix-Tedi-Scopes": "tedis:write",
	}),
} satisfies Partial<BaseContext>;

function context(patch: Partial<BaseContext> = {}): BaseContext {
	return {
		authType: "user",
		user: { sub: "owner-1" },
		userRole: "owner",
		organizationId: "org-1",
		db: {},
		env: { ENVIRONMENT: "development" },
		headers: new Headers(),
		url: new URL("https://api.test/rpc/skills"),
		rateLimiter: { limit: async () => ({ success: true }) },
		...patch,
	} as BaseContext;
}

function client(patch?: Partial<BaseContext>) {
	return createRouterClient(skillsRunWorkflow, { context: context(patch) });
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.getTediOrganizationId.mockResolvedValue("org-1");
	mocks.getSkillEntry.mockResolvedValue(draft);
	mocks.callSkillRuntime.mockResolvedValue({
		runId: "run-1",
		workflowInstanceId: "run-1",
		status: "queued",
	});
});

describe("interactive workflow dispatch", () => {
	it("refuses an unconfirmed destructive skill before dispatch", async () => {
		mocks.getSkillEntry.mockResolvedValue({
			...draft,
			lifecycleState: "active",
			content:
				"---\ncapabilities:\n  expectedAnnotations:\n    destructive: true\n---\n# Example",
		});
		const run = client();
		await expect(
			run({ ...request, confirmDestructive: false }),
		).rejects.toMatchObject({
			code: "PRECONDITION_FAILED",
			data: { skillRevision: 7 },
		});
		expect(mocks.callSkillRuntime).not.toHaveBeenCalled();

		await run({
			...request,
			confirmDestructive: true,
			expectedSkillRevision: 7,
		});
		expect(mocks.callSkillRuntime).toHaveBeenCalledOnce();
	});
});

describe("certification run admission", () => {
	it("dispatches and audits an owner's pinned proposal test from Home", async () => {
		mocks.getSkillEntry.mockResolvedValue(proposal);
		const payload: HomeToolWritePayload = {
			kind: "home_tool_write",
			appSlug: "tedix",
			toolName: "skills.run_workflow",
			organizationId: "org-1",
			homeRunId: "home-run",
			conversationId: "conversation",
			initiatedByUserId: "owner-1",
			args: {
				...certification,
				idempotencyKey: "home-test",
				params: { probe: true },
			},
		};
		expect(
			await executeOwnerSkillCertification(context(), payload),
		).toMatchObject({ ok: true });
		expect(mocks.callSkillRuntime).toHaveBeenCalledWith(
			expect.anything(),
			"/run",
			expect.objectContaining({
				certification: true,
				createdBy: "user:owner-1",
				skillRevision: 7,
				params: { probe: true },
			}),
		);
		expect(mocks.insertAuditEvent).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				actorId: "owner-1",
				action: "skill.certification.started",
				resourceId: "run-1",
				metadata: expect.objectContaining({ revision: 7 }),
			}),
		);
	});

	it("allows a signed-in admin to certify a draft", async () => {
		await client({ userRole: "admin" })(certification);
		expect(mocks.callSkillRuntime).toHaveBeenCalledOnce();
	});

	it.each([
		[
			"member with run permission",
			{ userRole: "member", userPermissionOverrides: ["tedis:update"] },
		],
		[
			"external agent with an owner identity",
			{ externalAgentPrincipalId: "executor" },
		],
		["owner acting as a tedi", { tediId: request.tediId }],
		[
			"service binding carrying an owner ID",
			{ ...unattended, gatewayEndUserId: "owner-1" },
		],
		[
			"API key with run scope",
			{
				authType: "apikey",
				user: undefined,
				userRole: undefined,
				apiKey: {
					id: "key-1",
					organizationId: "org-1",
					name: "test",
					scopes: ["tedis:write"],
				},
			},
		],
	] satisfies [string, Partial<BaseContext>][])(
		"refuses certification by a %s",
		async (_caller, patch) => {
			await expect(client(patch)(certification)).rejects.toMatchObject({
				code: "FORBIDDEN",
				message: expect.stringContaining("Certification runs require"),
			});
			expect(mocks.callSkillRuntime).not.toHaveBeenCalled();
		},
	);

	it("rejects an unreviewed revision before certification dispatch", async () => {
		await expect(
			client()({ ...certification, expectedSkillRevision: 6 }),
		).rejects.toMatchObject({ code: "CONFLICT" });
		expect(mocks.callSkillRuntime).not.toHaveBeenCalled();
	});

	it("rejects another organization's tedi before certification dispatch", async () => {
		mocks.getTediOrganizationId.mockResolvedValue("org-other");
		await expect(client()(certification)).rejects.toMatchObject({
			code: "NOT_FOUND",
		});
		expect(mocks.callSkillRuntime).not.toHaveBeenCalled();
	});
});

describe("draft lifecycle", () => {
	it("does not let probe or certification params authorize a draft proposal", async () => {
		mocks.getSkillEntry.mockResolvedValue(proposal);
		await expect(
			client()({ ...request, params: { probe: true, certification: true } }),
		).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("Skill is draft"),
		});
		expect(mocks.callSkillRuntime).not.toHaveBeenCalled();
	});

	it("blocks unattended dispatch even for a read-only draft", async () => {
		mocks.getSkillEntry.mockResolvedValue({
			...draft,
			content: "---\ncapabilities:\n  mcp:\n    work: [list_work_items]\n---\n",
			files: {
				"scripts/workflow.ts":
					"export default { async run(ctx) { return ctx.mcp.work.list_work_items({}); } }",
			},
		});
		await expect(client(unattended)(request)).rejects.toMatchObject({
			code: "FORBIDDEN",
			message: expect.stringContaining("Skill is draft"),
		});
		expect(mocks.callSkillRuntime).not.toHaveBeenCalled();
	});

	it.each(["active", "proven", "crystallized"])(
		"dispatches an unattended %s skill without certification",
		async (lifecycleState) => {
			mocks.getSkillEntry.mockResolvedValue({ ...draft, lifecycleState });
			await client(unattended)(request);
			expect(mocks.callSkillRuntime).toHaveBeenCalledWith(
				expect.anything(),
				"/run",
				expect.objectContaining({
					certification: false,
					createdBy: "service-binding",
				}),
			);
		},
	);
});
