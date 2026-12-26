/**
 * A skill's destructive call that has no standing consent waits for a person.
 * Runs the real request, decision and single-use claim against Postgres; only
 * the skill run, membership and the runtime wake-up are stubbed.
 */
import { createRouterClient } from "@orpc/server";
import { parseCapabilityManifest } from "@tedix/api-contract/utils/skill-manifest";
import { beforeEach, expect, it, vi } from "vite-plus/test";
import {
	migratedCoreFixture,
	seedCoreOrganizations,
	seedCoreTedi,
} from "../../../test/core-postgres";
import type { BaseContext } from "../orpc";
import { bindTestContexts } from "../test-context";
import { requestSkillToolApproval } from "./mcp-governance-skill-approvals";
import { tediApprovalsContractRouter } from "./tedi-approvals";

const mocks = vi.hoisted(() => ({
	membership: vi.fn(),
	run: vi.fn(),
	wake: vi.fn(),
}));
vi.mock("@tedix/db/queries/cognitive/skill-lookups", async (load) => ({
	...(await load<object>()),
	getSkillEntry: async () => ({
		title: "Sync graph",
		revision: 4,
		lifecycleState: "active",
	}),
}));
vi.mock("@tedix/db/queries/skill-runs/reports", async (load) => ({
	...(await load<object>()),
	getSkillRun: mocks.run,
}));
vi.mock("@tedix/db/queries/cognitive/skill-mcp-runtime-bindings", () => ({
	resolveSkillMcpNamespaceSlugs: async () => ({
		namespaceToSlug: { graph: "graph" },
	}),
}));
vi.mock("../org-membership", async (load) => ({
	...(await load<object>()),
	isActiveOwnerOrAdmin: mocks.membership,
}));
vi.mock("../../services/skill-runtime-client", async (load) => ({
	...(await load<object>()),
	callSkillRuntime: mocks.wake,
}));
vi.mock("../../services/learning-interaction-recorder", async (load) => ({
	...(await load<object>()),
	recordObservedLearningInteraction: vi.fn(),
}));

const TEDI_ID = "9a8b7c6d-5e4f-4a3b-9c8d-7e6f5a4b3c2d";
const call = {
	organizationId: "org-1",
	runId: "run-1",
	skillId: "skill-1",
	tediId: TEDI_ID,
	executionEpoch: 2,
	namespace: "graph",
	method: "write_cypher",
	appSlug: "graph",
	toolId: "write-cypher",
	mountDigest: "a".repeat(64),
	callKey: `wfidem_${"d".repeat(64)}`,
	stepName: "write-graph",
	args: { query: "MERGE (n:Node {id: $id})", params: { id: "one" } },
	create: true,
};
const run = {
	id: call.runId,
	skillId: call.skillId,
	tediId: TEDI_ID,
	executionEpoch: 2,
	skillRevision: 4,
	workflowSourceHash: "c".repeat(64),
	status: "running",
	capabilityManifest: parseCapabilityManifest(`---
capabilities:
  mcp:
    graph: [write_cypher]
  expectedAnnotations:
    destructive: true
---
`),
};
const env = { ENVIRONMENT: "test" } as unknown as CloudflareEnv;
const { apiKeyContext, userContext } = bindTestContexts({
	url: "https://api.tedix.test/rpc/tediApprovals/resolve",
	user: { permissions: ["os:approve"], sub: "owner-1" },
});

async function fixture() {
	const { db } = await migratedCoreFixture();
	await seedCoreOrganizations(db, "org-1", "org-2");
	await seedCoreTedi(db, "org-1", TEDI_ID);
	const gateway = createRouterClient(
		{ requestSkillToolApproval },
		{
			context: {
				authType: "service-binding",
				organizationId: "org-1",
				db,
				env,
				headers: new Headers({ "X-Service-Binding": "true" }),
				url: new URL("https://api.test/rpc"),
				rateLimiter: { limit: async () => ({ success: true }) },
			} as unknown as BaseContext,
		},
	);
	const decideAs = (context: BaseContext) =>
		createRouterClient(tediApprovalsContractRouter, { context }).resolve;
	return {
		db,
		request: gateway.requestSkillToolApproval,
		decideAs,
		decide: decideAs(userContext({ db, env })),
	};
}

beforeEach(() => {
	vi.clearAllMocks();
	mocks.membership.mockResolvedValue(true);
	mocks.run.mockResolvedValue(run);
	mocks.wake.mockResolvedValue({});
});

it("opens one card per exact call, and one approval sends that call once", async () => {
	const { request, decide } = await fixture();
	await expect(request({ ...call, create: false })).resolves.toEqual({
		status: "none",
	});
	const [first, retry] = await Promise.all([request(call), request(call)]);
	expect(first).toMatchObject({ status: "pending" });
	expect(retry).toEqual(first);
	const other = await request({
		...call,
		args: { ...call.args, params: { id: "two" } },
	});
	expect(other.approvalRequestId).not.toBe(first.approvalRequestId);

	await decide({ id: first.approvalRequestId!, status: "approved" });
	expect(mocks.wake).toHaveBeenCalledExactlyOnceWith(
		expect.anything(),
		"/event",
		expect.objectContaining({ runId: "run-1", expectedExecutionEpoch: 2 }),
	);
	const answers = await Promise.all([
		request({ ...call, create: false }),
		request({ ...call, create: false }),
	]);
	expect(answers.map(({ status }) => status).sort()).toEqual([
		expect.stringMatching(/approved/),
		expect.stringMatching(/used|void/),
	]);
	await expect(request(call)).resolves.toMatchObject({ status: "used" });
	await expect(
		request({ ...call, args: { ...call.args, params: { id: "two" } } }),
	).resolves.toMatchObject({ status: "pending" });
});

it("parks and resumes a run no status read has marked running yet", async () => {
	mocks.run.mockResolvedValue({ ...run, status: "queued" });
	const { request, decide } = await fixture();
	const { approvalRequestId } = await request(call);
	await decide({ id: approvalRequestId!, status: "approved" });
	await expect(request({ ...call, create: false })).resolves.toMatchObject({
		status: "approved",
	});
});

it("refuses another organization, an ended run and an approver who lost the role", async () => {
	const { request, decide } = await fixture();
	await expect(request({ ...call, organizationId: "org-2" })).rejects.toThrow(
		/organization/,
	);
	const { approvalRequestId } = await request(call);
	mocks.run.mockResolvedValue({ ...run, status: "failed" });
	await expect(request(call)).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(
		decide({ id: approvalRequestId!, status: "approved" }),
	).rejects.toMatchObject({ code: "CONFLICT" });
	mocks.run.mockResolvedValue(run);
	await decide({ id: approvalRequestId!, status: "approved" });
	mocks.membership.mockResolvedValue(false);
	await expect(request(call)).resolves.toMatchObject({ status: "void" });
});

it("lets only a signed-in owner or admin decide", async () => {
	const { db, request, decide, decideAs } = await fixture();
	const { approvalRequestId } = await request(call);
	const decision = { id: approvalRequestId!, status: "approved" as const };
	const person = userContext({ db, env });
	for (const context of [
		apiKeyContext({ db, env, scopes: ["mcp:memory.admin"] }),
		{ ...person, externalAgentPrincipalId: "agent-1" } as BaseContext,
		{ ...person, ownerHostSessionId: "session-1" } as BaseContext,
	])
		await expect(decideAs(context)(decision)).rejects.toMatchObject({
			code: "FORBIDDEN",
		});
	mocks.membership.mockResolvedValue(false);
	await expect(decide(decision)).rejects.toMatchObject({ code: "FORBIDDEN" });
	await expect(request(call)).resolves.toMatchObject({ status: "pending" });
	expect(mocks.wake).not.toHaveBeenCalled();
});
