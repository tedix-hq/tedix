import { createRouterClient } from "@orpc/server";
import { issueWorkspaceViewerToken } from "@tedix/auth/workspace-viewer-token";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import { auditEvents, organizations } from "@tedix/db/schema-pg/tables/access";
import { tediApprovalRequests, tedis } from "@tedix/db/schema-pg/tables/tedis";
import { workItems } from "@tedix/db/schema-pg/tables/work";
import {
	osWorkspaceAccessEdges,
	osWorkspaces,
} from "@tedix/db/schema-pg/tables/workspaces";
import { and, asc, eq } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { canonicalDigest } from "../../lib/blueprint-digest";
import type { BaseContext } from "../orpc";
import { createApiPostgresFixture } from "./__tests__/api-postgres";
const mocks = vi.hoisted(() => ({
	member: vi.fn(),
	tedis: vi.fn(),
	skill: vi.fn(),
	skillBySlug: vi.fn(),
	policyTool: vi.fn(),
	policyRevisions: vi.fn(),
	policyGenerations: vi.fn(),
	policyFences: vi.fn(),
	policyProfile: vi.fn(),
	latch: vi.fn(),
	agent: vi.fn(),
	agentWork: vi.fn(),
	work: vi.fn(),
	machines: vi.fn(),
	machineOwners: vi.fn(),
	agentPrincipals: vi.fn(),
}));
vi.mock(
	"@tedix/db/queries/external-agent-identity/mcp-credentials",
	async (load) => ({
		...(await load<object>()),
		resolveAuthorizedExternalAgentMcpSession: mocks.agent,
	}),
);
vi.mock("@tedix/db/queries/work-items/attempt-reads", async (load) => ({
	...(await load<object>()),
	findAgentApprovalWork: mocks.agentWork,
}));
vi.mock("@tedix/db/queries/work-items/factory-state", async (load) => ({
	...(await load<object>()),
	getScopedWorkItem: mocks.work,
}));
vi.mock("@tedix/db/queries/member-reads", async (load) => ({
	...(await load<object>()),
	getMemberByUserId: mocks.member,
}));
vi.mock("@tedix/db/queries/organizations/records", { spy: true });
// Approval cards are created, found, decided and consumed in real migrated
// SQL; only the anchor tedi lookup is arranged.
vi.mock("@tedix/db/queries/owner-tool-approvals/lookup", async (load) => ({
	...(await load<object>()),
	getApprovalAnchor: mocks.tedis,
}));
vi.mock("@tedix/db/queries/cognitive/skill-lookups", async (load) => ({
	...(await load<object>()),
	getSkillEntry: mocks.skill,
	getSkillEntryBySlug: mocks.skillBySlug,
}));
vi.mock("@tedix/db/queries/tools/app-tools", async (load) => ({
	...(await load<object>()),
	getToolByIdForOrganization: mocks.policyTool,
}));
vi.mock("@tedix/db/queries/tenant-tool-policy/policies", async (load) => ({
	...(await load<object>()),
	findTenantToolPolicyRevisions: mocks.policyRevisions,
	findTenantToolPolicySubjectFences: mocks.policyFences,
}));
vi.mock(
	"@tedix/db/queries/tenant-tool-policy/identity-profiles",
	async (load) => ({
		...(await load<object>()),
		getProviderIdentityProfile: mocks.policyProfile,
	}),
);
vi.mock("@tedix/db/queries/tenant-tool-policy/resource-generations", () => ({
	getTenantToolPolicyResourceGenerations: mocks.policyGenerations,
}));
vi.mock("@tedix/db/queries/machines/reports", async (load) => ({
	...(await load<object>()),
	listMachines: mocks.machines,
	listMachineOwners: mocks.machineOwners,
}));
vi.mock(
	"@tedix/db/queries/external-agent-identity/principal-reads",
	async (load) => ({
		...(await load<object>()),
		listExternalAgentPrincipals: mocks.agentPrincipals,
	}),
);
import * as procedures from "./mcp-governance-owner-approval";
vi.mock("@tedix/db/queries/sensitive-data-latch", async (load) => ({
	...(await load<object>()),
	getRunSensitiveDataLatch: mocks.latch,
}));
const input = {
	organizationId: "org-1",
	userId: "owner-1",
	appSlug: "mail",
	toolId: "send",
	target: { transport: "mcp", mcpToolName: "send", configHash: "original" },
	args: { body: "Approved content" },
};
let fixture: Awaited<ReturnType<typeof createApiPostgresFixture>>;
function client(
	authType: BaseContext["authType"] = "service-binding",
	env: Partial<CloudflareEnv> = {},
) {
	return createRouterClient(procedures, {
		context: {
			authType,
			organizationId: "org-1",
			db: fixture.db,
			env: { ENVIRONMENT: "production", ...env } as CloudflareEnv,
			headers: new Headers(
				authType === "service-binding" ? { "X-Service-Binding": "true" } : {},
			),
			url: new URL("https://api.test/rpc"),
			rateLimiter: { limit: async () => ({ success: true }) },
		} as BaseContext,
	});
}
/** Stored approval cards, oldest first. */
async function cardIds() {
	const rows = await fixture.read(tediApprovalRequests, {
		orderBy: [asc(tediApprovalRequests.sequence)],
	});
	return rows.map(({ id }) => id);
}
async function card(index = 0) {
	const id = (await cardIds())[index];
	const stored = id ? await getApprovalRequestById(fixture.db, id) : undefined;
	if (!stored) throw new Error(`no approval card ${index}`);
	return stored;
}
async function auditFor(
	id: string | null | undefined,
	action = "approval.requested",
) {
	if (!id) throw new Error("Missing approval ID for audit readback");
	const [row] = await fixture.read(auditEvents, {
		where: and(eq(auditEvents.resourceId, id), eq(auditEvents.action, action)),
	});
	return row;
}
/** Record a person's (or the platform's) decision on a stored card. */
async function decide(
	id: string | undefined,
	status: string,
	resolvedBy: string | null,
) {
	if (!id) throw new Error("Missing approval ID for decision");
	await fixture.pg
		.update(tediApprovalRequests)
		.set({ status, resolvedBy, resolvedAt: tediApprovalRequests.createdAt })
		.where(eq(tediApprovalRequests.id, id));
}
async function consumedAt(index = 0) {
	return (await card(index)).payload.consumedAt;
}
async function setOrganizationMetadata(
	metadata: NonNullable<typeof organizations.$inferInsert.metadata>,
) {
	await fixture.pg
		.update(organizations)
		.set({ metadata })
		.where(eq(organizations.id, input.organizationId));
}
beforeEach(async () => {
	vi.clearAllMocks();
	fixture = await createApiPostgresFixture();
	await fixture.seed(organizations, [
		{ id: input.organizationId, name: "Example", slug: "example" },
		{ id: "org-2", name: "Other", slug: "other" },
		{ id: "target", name: "Target", slug: "target" },
	]);
	await fixture.seed(tedis, [
		{
			id: "anchor",
			organizationId: input.organizationId,
			name: "Anchor",
			slug: "anchor",
		},
	]);
	mocks.member.mockResolvedValue({ role: "owner", status: "active" });
	mocks.tedis.mockResolvedValue({ id: "anchor" });
	mocks.skill.mockResolvedValue(activeSkill);
	mocks.skillBySlug.mockResolvedValue(activeSkill);
	mocks.policyTool.mockResolvedValue(undefined);
	mocks.policyRevisions.mockResolvedValue([]);
	mocks.policyGenerations.mockResolvedValue([]);
	mocks.policyFences.mockResolvedValue([]);
	mocks.policyProfile.mockResolvedValue(undefined);
	mocks.machines.mockResolvedValue([]);
	mocks.machineOwners.mockResolvedValue(new Map());
	mocks.agentPrincipals.mockResolvedValue([]);
});
const activeSkill = {
	id: "skill-1",
	title: "Example Reddit research",
	lifecycleState: "active",
	revision: 4,
	files: { "scripts/workflow.ts": "export default {}" },
};
const skillStart = {
	...input,
	appSlug: "example-unified",
	toolId: "tedi_1__run_skill_workflow",
	target: { transport: "rpc", endpoint: "skills/runWorkflow" },
	args: { skillId: "skill-1", confirmDestructive: true, reason: "run" },
};
describe("exact fetch approvals", () => {
	const binding = {
		runRef: { kind: "skill_run" as const, id: "run-1" },
		latchedAt: "2026-11-01T00:00:00Z",
		url: "https://example.com/page",
		configHash: "hash",
	};
	const fetchInput = {
		...input,
		toolId: "fetch_page",
		target: { transport: "external", sensitiveDataEgress: binding },
		args: {},
	};
	async function seed() {
		await setOrganizationMetadata({ sensitiveDataEgressApproval: true });
		mocks.latch.mockResolvedValue({
			known: true,
			active: true,
			latch: { latchedAt: binding.latchedAt },
		});
		const result = await client().requestOwnerToolApproval(fetchInput);
		await decide(result.approvalRequestId, "approved", "owner-1");
		return { ...fetchInput, approvalRequestId: result.approvalRequestId };
	}
	it("stores the URL and retained lock in the existing audited approval card", async () => {
		const retry = await seed();
		expect(getOrganizationById).toHaveBeenCalledTimes(1);
		const stored = await card();
		expect(stored.description).toContain("Fetch https://example.com/page once");
		expect(stored.description).toContain("lock stays on");
		expect(await auditFor(stored.id)).toMatchObject({
			metadata: { sensitiveDataEgress: binding },
		});
		expect(await client().requestOwnerToolApproval(retry)).toMatchObject({
			approved: true,
		});
		expect(await consumedAt()).toEqual(expect.any(String));
	});
	it.each(["disabled", "ended", "URL changed"])(
		"does not consume an approval after %s",
		async (condition) => {
			const retry = await seed();
			if (condition === "disabled") await setOrganizationMetadata({});
			if (condition === "ended")
				mocks.latch.mockResolvedValue({
					known: true,
					active: false,
					latch: { latchedAt: binding.latchedAt },
				});
			if (condition === "URL changed")
				retry.target = {
					...retry.target,
					sensitiveDataEgress: {
						...binding,
						url: "https://other.example.com/",
					},
				};
			await expect(
				client().requestOwnerToolApproval(retry),
			).rejects.toMatchObject({ code: "FORBIDDEN" });
			expect(await consumedAt()).toBeUndefined();
		},
	);
});

describe("owner skill starts", () => {
	it("approves an active owner's start of an active executable skill", async () => {
		expect(
			await client().resolveOwnerSkillStart({
				organizationId: "org-1",
				userId: "owner-1",
				skillId: "skill-1",
			}),
		).toEqual({ approved: true, skillId: "skill-1", revision: 4 });
		expect(mocks.skill).toHaveBeenCalledWith(
			expect.anything(),
			"skill-1",
			"org-1",
		);
	});
	it.each([
		["a member", { role: "member", status: "active" }, activeSkill],
		["a suspended owner", { role: "owner", status: "suspended" }, activeSkill],
		["a draft", undefined, { ...activeSkill, lifecycleState: "draft" }],
		[
			"an archived skill",
			undefined,
			{ ...activeSkill, lifecycleState: "archived" },
		],
		["a skill without a workflow", undefined, { ...activeSkill, files: {} }],
		["a skill of another organization", undefined, undefined],
	])("refuses %s", async (_label, member, skill) => {
		if (member) mocks.member.mockResolvedValue(member);
		mocks.skill.mockResolvedValue(skill);
		expect(
			await client().resolveOwnerSkillStart({
				organizationId: "org-1",
				userId: "owner-1",
				skillId: "skill-1",
			}),
		).toEqual({ approved: false });
	});
	it("parks nothing for a skill the API would refuse", async () => {
		mocks.skill.mockResolvedValue(undefined);
		await expect(client().requestOwnerToolApproval(skillStart)).rejects.toThrow(
			/Skill not found/,
		);
		expect(await cardIds()).toEqual([]);
	});
});
describe("owner gateway approvals", () => {
	it("requires one visible enrollment decision and consumes it on the identical CLI retry", async () => {
		const enrollment = {
			...input,
			directUserCall: true,
			toolId: "external__create_external_agent_principal",
			target: {
				transport: "rpc",
				endpoint: "externalAgentIdentity/createPrincipal",
			},
			args: {
				organizationId: "org-1",
				key: "local-runner",
				credentialBindingType: "aih_m2m",
			},
		};
		const first = await client().requestOwnerToolApproval(enrollment);
		expect(first).toMatchObject({ approved: false, status: "pending" });
		expect(first.url).toContain(
			`/work?tab=needs-you&type=approvals&approval=${first.approvalRequestId}`,
		);
		expect((await card()).orgId).toBe("org-1");
		expect(await client().requestOwnerToolApproval(enrollment)).toMatchObject({
			approvalRequestId: first.approvalRequestId,
			status: "pending",
		});
		await decide(first.approvalRequestId, "approved", "user:owner-1");
		expect(
			await client().requestOwnerToolApproval({
				...enrollment,
				approvalRequestId: first.approvalRequestId,
			}),
		).toMatchObject({ approved: true });
		expect(await cardIds()).toHaveLength(1);
		expect(await consumedAt()).toEqual(expect.any(String));
		expect(await cardIds()).toHaveLength(1);
	});

	const ownMachineEnrollment = {
		...input,
		directUserCall: true,
		toolId: "external__create_external_agent_principal",
		target: {
			transport: "rpc",
			endpoint: "externalAgentIdentity/createPrincipal",
		},
		args: {
			organizationId: "org-1",
			key: "local-runner",
			credentialBindingType: "aih_m2m",
			scopes: ["mcp:work.read"],
			metadata: { provisionedBy: "tedix-cli", machineName: "Dev Mac" },
		},
	};
	const ownerPrincipal = (allowedScopes: string[]) => ({
		status: "active",
		credentialBindingType: "aih_m2m",
		createdByType: "user",
		createdById: "owner-1",
		metadata: { provisionedBy: "tedix-cli" },
		allowedScopes,
	});
	const ownerMachine = () => {
		mocks.member.mockResolvedValue({
			role: "owner",
			status: "active",
			userId: "canonical-1",
		});
		mocks.machines.mockResolvedValue([
			{
				machineName: "Dev Mac",
				executors: ["t3"],
				lastSeenAt: new Date().toISOString(),
				cliVersion: null,
				machineTools: [],
				online: true,
			},
		]);
		mocks.machineOwners.mockResolvedValue(
			new Map([["dev mac", "user:canonical-1"]]),
		);
		mocks.agentPrincipals.mockResolvedValue([
			ownerPrincipal(["mcp:work.read", "mcp:observe.read"]),
		]);
	};
	it("decides the owner's own-machine enrollment under the Auto rule and records it", async () => {
		ownerMachine();
		const result =
			await client().requestOwnerToolApproval(ownMachineEnrollment);
		expect(result).toMatchObject({
			approved: true,
			status: "policy",
			evidence: {
				approverId: "policy",
				approvedAt: expect.any(String),
				presentedHash: expect.any(String),
			},
		});
		expect(result.url).toContain(
			`/work?tab=needs-you&type=approvals&approval=${result.approvalRequestId}`,
		);
		expect(await card()).toMatchObject({
			actionType: "mcp.tool_call",
			payload: {
				kind: "mcp_tool_call",
				initiatedByUserId: "owner-1",
				approvalRule: "owner_machine_enrollment",
			},
			status: "approved",
			resolvedBy: "policy",
		});
		expect(await consumedAt()).toBeUndefined();
	});
	it.each([
		[
			"a machine that does not report for this owner",
			() =>
				mocks.machineOwners.mockResolvedValue(
					new Map([["dev mac", "user:someone-else"]]),
				),
		],
		[
			"a machine with no live lanes reporting",
			() => mocks.machines.mockResolvedValue([]),
		],
		[
			"a scope no live runner identity of this owner holds",
			() =>
				mocks.agentPrincipals.mockResolvedValue([
					ownerPrincipal(["mcp:observe.read"]),
				]),
		],
	])("still asks a person for %s", async (_label, arrange) => {
		ownerMachine();
		arrange();
		await expect(
			client().requestOwnerToolApproval(ownMachineEnrollment),
		).resolves.toMatchObject({ approved: false, status: "pending" });
	});
	it("decides a parked own-machine enrollment by policy on the CLI retry", async () => {
		mocks.machines.mockResolvedValue([]);
		const first = await client().requestOwnerToolApproval(ownMachineEnrollment);
		expect(first).toMatchObject({ approved: false, status: "pending" });

		ownerMachine();
		const retry = await client().requestOwnerToolApproval({
			...ownMachineEnrollment,
			approvalRequestId: first.approvalRequestId,
		});
		expect(retry).toMatchObject({
			approved: true,
			approvedUserId: "policy",
			approvalRequestId: first.approvalRequestId,
			status: "consumed",
			evidence: { approverId: "policy" },
		});
		expect(await card()).toMatchObject({
			status: "approved",
			resolvedBy: "policy",
			payload: { consumedAt: expect.any(String) },
		});
		expect(await cardIds()).toHaveLength(1);
	});
	it("creates an audited pending request in the existing OS queue", async () => {
		const result = await client().requestOwnerToolApproval(input);
		expect(result).toMatchObject({ approved: false, status: "pending" });
		expect(await card()).toMatchObject({
			id: result.approvalRequestId,
			status: "pending",
			actionType: "mcp.tool_call",
			payload: { initiatedByUserId: "owner-1", args: input.args },
		});
		expect(await auditFor(result.approvalRequestId)).toMatchObject({
			actorId: "owner-1",
			action: "approval.requested",
		});
		expect(await consumedAt()).toBeUndefined();
	});
	it("keeps submitted code and secrets out of the approval card", async () => {
		await client().requestOwnerToolApproval({
			...input,
			toolId: "execute",
			args: { code: "return 1", token: "private-value" },
		});
		const { description } = await card();
		expect(description).toMatch(/^Run the submitted code\./);
		expect(description).not.toContain("private-value");
		expect(description).not.toContain("return 1");
	});
	it.each([
		{ role: "member", status: "active" },
		{ role: "owner", status: "suspended" },
		undefined,
	])("rejects unauthorized membership %j", async (member) => {
		mocks.member.mockResolvedValue(member);
		await expect(client().requestOwnerToolApproval(input)).rejects.toThrow(
			/owner or admin/,
		);
		expect(await cardIds()).toEqual([]);
	});
	// Live 24 Oct 2026: withServiceAuth leaves context.organizationId unset, so
	// every production request was refused as an organization mismatch.
	function headerOnlyClient(orgHeader: string) {
		return createRouterClient(procedures, {
			context: {
				authType: "service-binding",
				db: fixture.db,
				env: { ENVIRONMENT: "production" } as CloudflareEnv,
				headers: new Headers({
					"X-Service-Binding": "true",
					"X-Tedix-Org-Id": orgHeader,
				}),
				url: new URL("https://api.test/rpc"),
				rateLimiter: { limit: async () => ({ success: true }) },
			} as BaseContext,
		});
	}
	it("parks a target admin request and links to the target OS", async () => {
		mocks.member.mockImplementation(async (_db, orgId) =>
			orgId === "target" ? { role: "admin", status: "active" } : undefined,
		);
		const result = await headerOnlyClient("target").requestOwnerToolApproval({
			...input,
			organizationId: "target",
			appSlug: "connect",
		});
		expect(result).toMatchObject({ approved: false, status: "pending" });
		expect(new URL(result.url).hostname).toBe("target.os.tedix.dev");
		expect(getOrganizationById).toHaveBeenCalledWith(
			expect.anything(),
			"target",
		);
		expect((await card()).orgId).toBe("target");
	});
	it.each([
		["target non-admin", { role: "member", status: "active" }],
		["hosting-only admin", undefined],
		["inactive target admin", { role: "admin", status: "suspended" }],
	])(
		"refuses a %s even with an active hosting admin membership",
		async (_label, targetMember) => {
			mocks.member.mockImplementation(async (_db, orgId) =>
				orgId === "target" ? targetMember : { role: "admin", status: "active" },
			);
			await expect(
				headerOnlyClient("target").requestOwnerToolApproval({
					...input,
					organizationId: "target",
				}),
			).rejects.toThrow(/owner or admin/);
			expect(mocks.member).toHaveBeenCalledWith(
				expect.anything(),
				"target",
				input.userId,
			);
			expect(await cardIds()).toEqual([]);
		},
	);
	it("refuses an approval for another organization than the header names", async () => {
		await expect(
			headerOnlyClient("org-2").requestOwnerToolApproval(input),
		).rejects.toThrow(/does not match the gateway context/);
		expect(await cardIds()).toEqual([]);
	});
	it("requires a trusted service binding", async () => {
		await expect(
			client("user").requestOwnerToolApproval(input),
		).rejects.toThrow();
		expect(await cardIds()).toEqual([]);
	});
	async function seed(status = "approved") {
		const result = await client().requestOwnerToolApproval(input);
		await decide(
			result.approvalRequestId,
			status,
			status === "approved" ? "owner-1" : null,
		);
		return { ...input, approvalRequestId: result.approvalRequestId };
	}
	it("consumes an approved exact call once", async () => {
		const retry = await seed();
		const row = await card();
		// Evidence comes from the stored request: its approver, and a hash of
		// the card's description plus the stored call identity and arguments.
		expect(await client().requestOwnerToolApproval(retry)).toMatchObject({
			approved: true,
			status: "consumed",
			evidence: {
				approverId: "owner-1",
				approvedAt: expect.any(String),
				presentedHash: await canonicalDigest({
					description: row.description,
					presentation: "owner_request.v1",
					appSlug: input.appSlug,
					toolId: input.toolId,
					requesterUserId: input.userId,
					argsDigest: await canonicalDigest(input.args),
				}),
			},
		});
		const refused = await client().requestOwnerToolApproval(retry);
		expect(refused).toMatchObject({ approved: false, status: "consumed" });
		expect(refused).not.toHaveProperty("evidence");
	});
	it("rechecks the owner-reviewed policy before consuming a replay", async () => {
		const mount = {
			version: 1 as const,
			organizationId: "org-1",
			rootAppId: "root",
			mountAppIds: ["root", "source"],
			sourceAppId: "source",
			sourceToolRowId: "tool-row",
			sourceToolId: "send",
			mountedToolId: "mail__send",
			transport: "mcp" as const,
			upstreamOperation: "send",
			endpointDigest: "a".repeat(64),
			authBindingDigest: "a".repeat(64),
			acceptsEmptyArguments: false,
			providerId: "provider",
			connectionInstanceId: "connection",
			connectionScope: "tenant" as const,
			requestedScopes: [],
			effectiveToolDigest: "a".repeat(64),
		};
		const probeMount = {
			...mount,
			sourceToolRowId: "probe",
			sourceToolId: "probe",
			mountedToolId: "mail__probe",
			upstreamOperation: "probe",
			acceptsEmptyArguments: true,
		};
		const profile = {
			version: 1 as const,
			operation: "probe",
			selectors: [["id"]],
		};
		const profileGenerations = await canonicalDigest({ mount: [], probe: [] });
		const profileDigest = await canonicalDigest({
			organizationId: "org-1",
			mount,
			probeMount,
			profile,
			safetyAttestation: "safe_empty_probe",
			resourceGenerationDigest: profileGenerations,
		});
		mocks.policyProfile.mockResolvedValue({
			id: "profile",
			organizationId: "org-1",
			mount,
			probeMount,
			profile,
			safetyAttestation: "safe_empty_probe",
			profileDigest,
			resourceGenerationDigest: profileGenerations,
			createdBy: "owner-1",
			createdAt: "2026-01-01",
			revokedAt: null,
		});
		const descriptor = {
			kind: "profile" as const,
			mount,
			profileId: "profile",
			profileDigest,
			actorUserId: "owner-1",
			accountRevisionDigest: "b".repeat(64),
		};
		const tool = { id: "tool-row", appId: "source", enabled: true, config: {} };
		const predicate = {
			version: 1,
			schema: {
				type: "object",
				properties: { body: { type: "string" } },
				required: ["body"],
				additionalProperties: false,
			},
		};
		const effect = {
			disposition: "ask",
			riskTier: "bounded_write",
			blastRadius: "single_resource",
		};
		const policySet = {
			evaluatorVersion: 1,
			defaultDisposition: "ask",
			rules: [{ id: "review", predicate, effect }],
		};
		const toolDigest = await canonicalDigest(tool);
		const descriptorDigest = await canonicalDigest(descriptor);
		const resourceGenerationDigest = await canonicalDigest([]);
		const ruleDigest = await canonicalDigest({
			organizationId: "org-1",
			appId: "source",
			rootAppId: "root",
			mountedToolId: "mail__send",
			toolRowId: "tool-row",
			toolDigest,
			mountDigest: descriptorDigest,
			resourceGenerationDigest,
			policySet,
		});
		const revision = {
			id: "rev-1",
			organizationId: "org-1",
			appId: "source",
			rootAppId: "root",
			mountedToolId: "mail__send",
			toolRowId: "tool-row",
			toolDigest,
			mountDigest: descriptorDigest,
			resourceGenerationDigest,
			mountDescriptor: descriptor,
			ruleDigest,
			predicate,
			effect,
			policySet,
			revokedAt: null,
		};
		mocks.policyTool.mockResolvedValue(tool);
		mocks.policyRevisions.mockResolvedValue([revision]);
		const fences = [
			{
				subjectKey: JSON.stringify(["user", "owner-1"]),
				sequence: 1,
				policyId: "rev-1",
				policyRowId: "rev-1",
				revokedAt: null,
			},
		];
		mocks.policyFences.mockResolvedValue(fences);
		const compositeDigest = await canonicalDigest({
			fences,
			decisions: [{ revisionId: "rev-1", ruleDigest }],
		});
		const bound = {
			...input,
			target: {
				...input.target,
				tenantPolicyBinding: {
					descriptor,
					descriptorDigest,
					revisionId: "rev-1",
					ruleDigest: compositeDigest,
				},
			},
		};
		const created = await client().requestOwnerToolApproval(bound);
		await decide(created.approvalRequestId, "approved", "owner-1");
		const retry = { ...bound, approvalRequestId: created.approvalRequestId };
		mocks.policyRevisions.mockResolvedValue([
			{ ...revision, revokedAt: "2026-01-01" },
		]);
		await expect(client().requestOwnerToolApproval(retry)).rejects.toThrow(
			/policy changed or was revoked/,
		);
		expect(await consumedAt()).toBeUndefined();
		mocks.policyRevisions.mockResolvedValue([revision]);
		expect(await client().requestOwnerToolApproval(retry)).toMatchObject({
			approved: true,
		});
	});
	it.each(["pending", "rejected", "cancelled", "expired"])(
		"does not execute a %s decision",
		async (status) => {
			expect(
				await client().requestOwnerToolApproval(await seed(status)),
			).toMatchObject({ approved: false, status });
			expect(await consumedAt()).toBeUndefined();
		},
	);
	it.each([
		[{ userId: "other-owner" }, /requester differ/],
		[{ toolId: "delete" }, /tool differ/],
		[{ target: { transport: "mcp", mcpToolName: "delete" } }, /target differ/],
		[{ args: { body: "Changed content" } }, /arguments differ/],
		[{ organizationId: "org-2" }, /./],
	])("rejects changed approval bindings %j", async (patch, reason) => {
		const retry = await seed();
		await expect(
			client().requestOwnerToolApproval({ ...retry, ...patch }),
		).rejects.toThrow(reason);
		expect(await consumedAt()).toBeUndefined();
	});
	it("binds dispatch across mounts before consuming approval", async () => {
		const call = {
			...input,
			target: { ...input.target, dispatchHash: "reviewed" },
		};
		const created = await client().requestOwnerToolApproval(call);
		await decide(created.approvalRequestId, "approved", "owner-1");
		const retry = {
			...call,
			appSlug: "example-unified",
			toolId: "mail__send",
			approvalRequestId: created.approvalRequestId,
		};
		await expect(
			client().requestOwnerToolApproval({
				...retry,
				target: { ...call.target, dispatchHash: "changed" },
			}),
		).rejects.toThrow(/target differ/);
		await expect(
			client().requestOwnerToolApproval({ ...retry, target: input.target }),
		).rejects.toThrow(/different call/);
		expect(await consumedAt()).toBeUndefined();
		await expect(
			client().requestOwnerToolApproval({
				...retry,
				target: { ...call.target, configHash: "other mount" },
			}),
		).resolves.toMatchObject({ approved: true, status: "consumed" });
	});
	it("refuses a stored approval without a dispatch hash on another mount", async () => {
		const created = await client().requestOwnerToolApproval(input);
		await decide(created.approvalRequestId, "approved", "owner-1");
		await expect(
			client().requestOwnerToolApproval({
				...input,
				appSlug: "example-unified",
				toolId: "mail__send",
				approvalRequestId: created.approvalRequestId,
			}),
		).rejects.toThrow(/different call/);
		expect(await consumedAt()).toBeUndefined();
	});
	it("requires the approver to remain an active owner/admin", async () => {
		const retry = await seed();
		mocks.member
			.mockResolvedValueOnce({ role: "owner", status: "active" })
			.mockResolvedValueOnce({ role: "member", status: "active" });
		expect(await client().requestOwnerToolApproval(retry)).toMatchObject({
			approved: false,
		});
		expect(await consumedAt()).toBeUndefined();
	});
	it("records a platform-default gateway approval as an approved policy row", async () => {
		const result = await client().recordPolicyToolApproval({
			organizationId: "org-1",
			appSlug: "example-unified",
			toolId: "tedi_1__run_skill_workflow",
			reason: "Starting runs run without approval (platform default)",
			operationId: "runs",
			tediId: "tedi-1",
		});
		expect(await card()).toMatchObject({
			id: result.approvalRequestId,
			orgId: "org-1",
			tediId: "anchor",
			actionType: "mcp.tool_call",
			status: "approved",
			resolvedBy: "policy",
			resolution: "Starting runs run without approval (platform default)",
			payload: { platformOperation: "runs", initiatedByTediId: "tedi-1" },
		});
		expect(
			await auditFor(result.approvalRequestId, "approval.approved"),
		).toMatchObject({
			action: "approval.approved",
			actorType: "tedi",
			metadata: { resolvedBy: "policy" },
		});
	});
});

describe("a tedi's own call from a workspace chat", () => {
	const secret = "fixture-signing-secret";
	const viewer = {
		organizationId: "org-1",
		tediId: "tedi-1",
		viewerSubject: "owner-1",
		workspaceId: "ws-1",
		conversationId: "conv-1",
	};
	const target = { ...input.target, dispatchHash: "dispatch-1" };
	const { userId: _userId, ...toolCall } = { ...input, target };
	const ask = async (patch: object = {}, signed: object = {}, key = secret) =>
		client("service-binding", {
			SECRETS_MASTER_KEY: secret,
		}).requestOwnerToolApproval({
			...toolCall,
			requestingTedi: {
				tediId: "tedi-1",
				scopes: ["connections.execute"],
				workspaceViewer: await issueWorkspaceViewerToken(key, {
					...viewer,
					...signed,
				}),
			},
			...patch,
		});
	beforeEach(() =>
		fixture.seed(tedis, [
			{
				id: "tedi-1",
				organizationId: "org-1",
				name: "Mail tedi",
				slug: "mail",
			},
		]),
	);

	it("parks one card for the person who asked and runs it once, only as the tedi", async () => {
		const first = await ask();
		expect(first).toMatchObject({ approved: false, status: "pending" });
		expect(await ask()).toMatchObject({
			approvalRequestId: first.approvalRequestId,
		});
		expect(await cardIds()).toHaveLength(1);
		const stored = await card();
		expect(stored.payload).toMatchObject({
			initiatedByUserId: "owner-1",
			initiatedByTediId: "tedi-1",
			requestingTedi: { tediId: "tedi-1", conversationId: "conv-1" },
		});
		expect(JSON.stringify(stored.payload)).not.toContain("workspaceViewer");
		expect(stored.description).toContain("Mail tedi, asked by");
		expect(await auditFor(stored.id)).toMatchObject({
			actorType: "tedi",
			actorId: "tedi-1",
		});

		const replay = {
			...toolCall,
			userId: "owner-1",
			replayUserId: "owner-1",
			approvalRequestId: first.approvalRequestId,
		};
		expect(await client().requestOwnerToolApproval(replay)).toMatchObject({
			approved: false,
		});
		await decide(first.approvalRequestId, "approved", "user:owner-2");
		// The person cannot run the tedi's approved call as their own.
		expect(
			await client().requestOwnerToolApproval({
				...replay,
				replayUserId: undefined,
			}),
		).toMatchObject({ approved: false });
		expect(await consumedAt()).toBeUndefined();
		expect(await client().requestOwnerToolApproval(replay)).toMatchObject({
			approved: true,
			replayTedi: { tediId: "tedi-1", scopes: ["connections.execute"] },
		});
		expect(await client().requestOwnerToolApproval(replay)).toMatchObject({
			approved: false,
		});
	});

	it("creates no card for an unproven asker, a plain member or a mixed request", async () => {
		for (const attempt of [
			() => ask({}, {}, "another-secret"),
			() => ask({}, { tediId: "tedi-2" }),
			() => ask({}, { organizationId: "org-2" }),
			() => ask({ userId: "owner-1" }),
			() => ask({ directUserCall: true }),
			() => ask({ approvalRequestId: crypto.randomUUID() }),
		])
			await expect(attempt()).rejects.toMatchObject({ code: "FORBIDDEN" });
		mocks.member.mockResolvedValue({ role: "member", status: "active" });
		await expect(ask()).rejects.toThrow(/only an owner or admin can ask/);
		expect(await cardIds()).toEqual([]);
	});

	describe("showing a website draft", () => {
		const preview = {
			toolId: "cms_demo__content_preview_url",
			target: { ...target, mcpToolName: "content_preview_url" },
			draftPreview: "link_withheld" as const,
		};
		const workspaceId = viewer.workspaceId;
		beforeEach(() =>
			fixture.seed(osWorkspaces, [
				{
					id: workspaceId,
					organizationId: "org-1",
					name: "Website",
					slug: "website",
					status: "active",
					visibility: "private",
					ownerUserId: "owner-1",
					createdById: "owner-1",
					createdByKind: "user",
					createdAt: "2026-11-21",
					updatedAt: "2026-11-21",
				},
			]),
		);

		it("needs no card in a chat only the person who asked can open", async () => {
			expect(await ask(preview)).toMatchObject({
				approved: true,
				status: "private_preview",
				approvedUserId: "owner-1",
			});
			expect(await cardIds()).toEqual([]);
		});

		it.each<[string, () => Promise<unknown>, object?]>([
			[
				"everyone in the organization can open the workspace",
				() =>
					fixture.pg
						.update(osWorkspaces)
						.set({ visibility: "org" })
						.where(eq(osWorkspaces.id, workspaceId)),
			],
			[
				"another person was added to the workspace",
				() =>
					fixture.seed(osWorkspaceAccessEdges, [
						{
							id: "edge-1",
							organizationId: "org-1",
							workspaceId,
							edgeKey: "owner-1:owner-2",
							kind: "user",
							targetUserId: "owner-2",
							role: "use",
							createdAt: "2026-11-21",
							updatedAt: "2026-11-21",
						},
					]),
			],
			[
				"the workspace belongs to someone else",
				() =>
					fixture.pg
						.update(osWorkspaces)
						.set({ ownerUserId: "owner-2" })
						.where(eq(osWorkspaces.id, workspaceId)),
			],
			[
				"the link would reach the tedi",
				async () => undefined,
				{ draftPreview: "review" },
			],
			[
				"the call is another tool, such as publishing",
				async () => undefined,
				{ target: { ...target, mcpToolName: "content_publish" } },
			],
		])("still asks when %s", async (_, arrange, patch = {}) => {
			await arrange();
			expect(await ask({ ...preview, ...patch })).toMatchObject({
				approved: false,
				status: "pending",
			});
			expect(await cardIds()).toHaveLength(1);
		});
	});
});

describe("agent exact native approvals", () => {
	const requestingAgent = {
		principalId: "11111111-1111-4111-8111-111111111111",
		sessionId: "22222222-2222-4222-8222-222222222222",
		clientRecordId: "client-1",
	};
	const workItemId = "33333333-3333-4333-8333-333333333333";
	const admittedWork = {
		workItemId,
		attemptId: "attempt-1",
		accountableOwnerType: "user",
		accountableOwnerId: "owner-1",
		reviewerType: null,
		reviewerId: null,
	};
	const call = {
		...input,
		userId: undefined,
		requestingAgent,
		toolId: "cms_landing__menu_set_items",
		target: {
			transport: "rpc",
			endpoint: "cmsLanding/menuSetItems",
			configHash: "config-1",
			dispatchHash: "dispatch-1",
		},
		args: { items: [{ label: "Home", url: "/" }] },
	};
	function seedWork(version: number) {
		return fixture.seed(workItems, [
			{
				id: workItemId,
				orgId: input.organizationId,
				title: "Approval",
				disposition: "accepted",
				accountableOwnerType: "user",
				accountableOwnerId: "owner-1",
				createdAt: "2026-11-21",
				version,
				admissionSpecRevision: "test",
			},
		]);
	}
	beforeEach(() => {
		mocks.agent.mockResolvedValue({
			principal: {
				credentialBindingType: "aih_m2m",
				credentialBindingId: "machine-client",
			},
			session: { externalSessionKey: "codex:example" },
			credential: { mcpServerId: "resource-1" },
		});
		mocks.agentWork.mockResolvedValue(admittedWork);
		mocks.work.mockResolvedValue({
			id: workItemId,
			version: 4,
			disposition: "accepted",
		});
	});
	it.each(["aih_m2m", "owner_user"])(
		"parks a %s agent's exact call for its Work owner and reuses its pending card",
		async (credentialBindingType) => {
			mocks.agent.mockResolvedValue({
				principal: {
					credentialBindingType,
					credentialBindingId:
						credentialBindingType === "owner_user"
							? "owner-1"
							: "machine-client",
				},
				session: { externalSessionKey: "codex:example" },
			});
			const first = await client().requestOwnerToolApproval(call);
			expect(first.approved).toBe(false);
			expect((await card()).payload).toMatchObject({
				requestingAgent,
				workItemId,
				requestingAttemptId: "attempt-1",
				initiatedByUserId: "owner-1",
				approverUserId: "owner-1",
				args: call.args,
				target: call.target,
			});
			expect(await auditFor(first.approvalRequestId)).toMatchObject({
				actorType: "external_agent",
				actorId: requestingAgent.principalId,
			});
			expect(await client().requestOwnerToolApproval(call)).toMatchObject({
				approvalRequestId: first.approvalRequestId,
				status: "pending",
				approved: false,
			});
			expect(await cardIds()).toHaveLength(1);
			expect(await consumedAt()).toBeUndefined();
		},
	);
	it("returns the stored runner identity only on a valid, single-use native replay", async () => {
		await seedWork(4);
		const runner = {
			...call,
			requestingAgent: { ...requestingAgent, clientRecordId: "session:runner" },
		};
		const first = await client().requestOwnerToolApproval(runner);
		await decide(first.approvalRequestId, "approved", "user:owner-1");
		const retry = { ...runner, approvalRequestId: first.approvalRequestId };
		const replay = { ...retry, requestingAgent: undefined, userId: "owner-1" };
		expect(await client().requestOwnerToolApproval(retry)).not.toHaveProperty(
			"replayAgent",
		);
		expect(await client().requestOwnerToolApproval(replay)).toMatchObject({
			approved: false,
		});
		const dispatch = { ...replay, replayUserId: "owner-1" };
		mocks.agent.mockResolvedValueOnce(null);
		expect(await client().requestOwnerToolApproval(dispatch)).toMatchObject({
			approved: false,
		});
		expect(await consumedAt()).toBeUndefined();
		expect(await client().requestOwnerToolApproval(dispatch)).toMatchObject({
			approved: true,
			replayAgent: {
				...runner.requestingAgent,
				clientId: `external-agent:${requestingAgent.principalId}`,
				mcpServerId: "resource-1",
			},
		});
		expect(
			await client().requestOwnerToolApproval(dispatch),
		).not.toHaveProperty("replayAgent");
	});
	it("parks one exact MCP call, allows polling only, and fences human replay to its approver and Work revision", async () => {
		const connected = {
			...call,
			target: {
				transport: "mcp",
				mcpToolName: "menu_set_items",
				mcpServerUrl: "https://builder.example.test/mcp",
				configHash: "config-1",
				dispatchHash: "dispatch-1",
			},
		};
		const first = await client().requestOwnerToolApproval(connected);
		const row = await card();
		expect(row.payload).toMatchObject({
			requestingAgent,
			requestingAttemptId: "attempt-1",
			workItemId,
			requestingWorkVersion: 4,
			target: connected.target,
			args: call.args,
			approverUserId: "owner-1",
		});
		expect(await client().requestOwnerToolApproval(connected)).toMatchObject({
			approvalRequestId: first.approvalRequestId,
		});
		expect(await cardIds()).toHaveLength(1);
		await decide(first.approvalRequestId, "approved", "user:owner-1");
		const retry = { ...connected, approvalRequestId: first.approvalRequestId };
		expect(await client().requestOwnerToolApproval(retry)).toMatchObject({
			approved: false,
		});
		expect(await consumedAt()).toBeUndefined();
		const replay = { ...retry, requestingAgent: undefined, userId: "owner-1" };
		for (const patch of [
			{ args: { items: [] } },
			{
				target: {
					...connected.target,
					mcpServerUrl: "https://other.example.test/mcp",
				},
			},
		]) {
			await expect(
				client().requestOwnerToolApproval({
					...replay,
					...patch,
					replayUserId: "owner-1",
				}),
			).rejects.toThrow(/different call/);
		}
		for (const replayUserId of [undefined, "other-owner"]) {
			expect(
				await client().requestOwnerToolApproval({ ...replay, replayUserId }),
			).toMatchObject({ approved: false });
		}
		expect(await consumedAt()).toBeUndefined();
		await seedWork(5);
		// The read saw version 4, but an edit won before the atomic claim.
		expect(
			await client().requestOwnerToolApproval({
				...replay,
				replayUserId: "owner-1",
			}),
		).toMatchObject({ approved: false });
		await fixture.pg
			.update(workItems)
			.set({ version: 4 })
			.where(eq(workItems.id, workItemId));
		expect(
			await client().requestOwnerToolApproval({
				...replay,
				replayUserId: "owner-1",
			}),
		).toMatchObject({ approved: true });
		expect(
			await client().requestOwnerToolApproval({
				...replay,
				replayUserId: "owner-1",
			}),
		).toMatchObject({ approved: false });
		mocks.work.mockResolvedValue({
			id: workItemId,
			version: 5,
			disposition: "accepted",
			title: "A different outcome",
		});
		await expect(client().requestOwnerToolApproval(retry)).rejects.toThrow(
			/Work changed/,
		);
		await expect(
			client().requestOwnerToolApproval({ ...replay, replayUserId: "owner-1" }),
		).rejects.toThrow(/Work changed/);
	});
	it("creates no MCP approval without a qualifying live Attempt", async () => {
		mocks.agentWork.mockResolvedValue(undefined);
		await expect(
			client().requestOwnerToolApproval({
				...call,
				target: { transport: "mcp" },
			}),
		).rejects.toThrow(/live Work Attempt/);
		expect(await cardIds()).toEqual([]);
	});
	it.each([
		"revoked",
		"foreign owner",
		"owner-bound foreign Work",
		"non-user owner",
		"no Attempt",
		"foreign Work",
		"external",
		"self approval",
	])("refuses %s without a new card or execution", async (mode) => {
		if (mode === "revoked") mocks.agent.mockResolvedValue(null);
		if (mode === "owner-bound foreign Work")
			mocks.agent.mockResolvedValue({
				principal: {
					credentialBindingType: "owner_user",
					credentialBindingId: "other",
				},
				session: { externalSessionKey: "codex:example" },
			});
		if (mode === "non-user owner")
			mocks.agentWork.mockResolvedValue({
				...admittedWork,
				accountableOwnerType: "tedi",
			});
		if (mode === "no Attempt") mocks.agentWork.mockResolvedValue(undefined);
		if (mode === "self approval")
			mocks.agentWork.mockResolvedValue({
				...admittedWork,
				reviewerType: "user",
				reviewerId: requestingAgent.principalId,
			});
		await expect(
			client().requestOwnerToolApproval({
				...call,
				...(mode === "foreign owner" ? { userId: "other" } : {}),
				...(mode === "foreign Work"
					? { workItemId: "55555555-5555-4555-8555-555555555555" }
					: {}),
				...(mode === "external" ? { target: { transport: "external" } } : {}),
			}),
		).rejects.toThrow();
		expect(await cardIds()).toEqual([]);
	});
	it("returns the open card to a retry from a later Attempt or with other arguments", async () => {
		const first = await client().requestOwnerToolApproval(call);
		mocks.agentWork.mockResolvedValue({
			...admittedWork,
			attemptId: "attempt-2",
		});
		// A restart bumps the version without changing the approved scope.
		mocks.work.mockResolvedValue({
			id: workItemId,
			version: 5,
			disposition: "accepted",
		});
		expect(await client().requestOwnerToolApproval(call)).toEqual({
			approved: false,
			approvalRequestId: first.approvalRequestId,
			status: "pending",
			url: first.url,
		});
		expect((await card()).payload).toMatchObject({
			requestingAttemptId: "attempt-2",
			requestingWorkVersion: 5,
			args: call.args,
		});
		// The moved card is found again as this Attempt's exact call.
		expect(await client().requestOwnerToolApproval(call)).toMatchObject({
			approvalRequestId: first.approvalRequestId,
		});
		expect(
			await client().requestOwnerToolApproval({
				...call,
				args: { items: [] },
			}),
		).toMatchObject({
			approvalRequestId: first.approvalRequestId,
			status: "pending",
			forEarlierCall: true,
		});
		expect((await card()).payload.args).toEqual(call.args);
		expect(await cardIds()).toHaveLength(1);
	});
});

describe("owner role delegation", () => {
	it.each(["owner", "admin"])(
		"authorizes a %s's own direct call inline",
		async (role) => {
			mocks.member.mockResolvedValue({ role, status: "active" });
			expect(
				await client().requestOwnerToolApproval({
					...input,
					directUserCall: true,
				}),
			).toMatchObject({
				approved: true,
				status: "self_authorized",
				approvedUserId: "owner-1",
			});
			expect(await cardIds()).toEqual([]);
		},
	);
	it("shows the required role before approval and grants only the active approver", async () => {
		const ownerOnly = {
			...input,
			target: { ...input.target, requiredRole: "owner" },
		};
		const created = await client().requestOwnerToolApproval(ownerOnly);
		expect((await card()).description).toContain(
			"Only an owner can run this tool",
		);
		await decide(created.approvalRequestId, "approved", "user:approver-1");
		const retry = {
			...ownerOnly,
			approvalRequestId: created.approvalRequestId,
		};
		mocks.member.mockImplementation(async (_db, _org, userId) => ({
			role: userId === "approver-1" ? "member" : "owner",
			status: "active",
		}));
		expect(await client().requestOwnerToolApproval(retry)).toMatchObject({
			approved: false,
		});
		expect(await consumedAt()).toBeUndefined();
		mocks.member.mockResolvedValue({ role: "owner", status: "active" });
		expect(await client().requestOwnerToolApproval(retry)).toMatchObject({
			approved: true,
			approvedUserId: "approver-1",
		});
		const reused = await client().requestOwnerToolApproval(retry);
		expect(reused.approved).toBe(false);
		expect(reused.approvedUserId).toBeUndefined();
	});
});

it("refuses an admin's direct call to an owner-only tool", async () => {
	mocks.member.mockResolvedValue({ role: "admin", status: "active" });
	await expect(
		client().requestOwnerToolApproval({
			...input,
			directUserCall: true,
			target: { ...input.target, requiredRole: "owner" },
		}),
	).rejects.toThrow("Only an owner can run this tool");
	expect(await cardIds()).toEqual([]);
});
