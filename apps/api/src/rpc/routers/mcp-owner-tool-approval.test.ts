import { createRouterClient } from "@orpc/server";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { getOrganizationById } from "@tedix/db/queries/organizations";
import { organizations } from "@tedix/db/schema/organizations";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { canonicalDigest } from "../../lib/blueprint-digest";
import type { BaseContext } from "../orpc";
import { createApiSqliteFixture } from "./__tests__/api-sqlite";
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
vi.mock("@tedix/db/queries/organization-members", async (load) => ({
	...(await load<object>()),
	getMemberByUserId: mocks.member,
}));
vi.mock("@tedix/db/queries/organizations", { spy: true });
// Approval cards are created, found, decided and consumed in real migrated
// SQL; only the anchor tedi lookup is arranged.
vi.mock("@tedix/db/queries/owner-tool-approval-execution", async (load) => ({
	...(await load<object>()),
	getApprovalAnchor: mocks.tedis,
}));
vi.mock("@tedix/db/queries/cognitive/skill-crud", async (load) => ({
	...(await load<object>()),
	getSkillEntry: mocks.skill,
	getSkillEntryBySlug: mocks.skillBySlug,
}));
vi.mock("@tedix/db/queries/tools", async (load) => ({
	...(await load<object>()),
	getToolByIdForOrganization: mocks.policyTool,
}));
vi.mock("@tedix/db/queries/tenant-tool-policy", async (load) => ({
	...(await load<object>()),
	findTenantToolPolicyRevisions: mocks.policyRevisions,
	findTenantToolPolicySubjectFences: mocks.policyFences,
	getProviderIdentityProfile: mocks.policyProfile,
	getTenantToolPolicyResourceGenerations: mocks.policyGenerations,
}));
vi.mock("@tedix/db/queries/machines", async (load) => ({
	...(await load<object>()),
	listMachines: mocks.machines,
	listMachineOwners: mocks.machineOwners,
}));
vi.mock(
	"@tedix/db/queries/external-agent-identity/principals",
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
let fixture: ReturnType<typeof createApiSqliteFixture>;
function client(authType = "service-binding") {
	return createRouterClient(procedures, {
		context: {
			authType,
			organizationId: "org-1",
			db: fixture.db,
			env: { ENVIRONMENT: "production" },
			headers: new Headers(
				authType === "service-binding" ? { "X-Service-Binding": "true" } : {},
			),
			url: new URL("https://api.test/rpc"),
			rateLimiter: { limit: async () => ({ success: true }) },
		} as BaseContext,
	});
}
/** Stored approval cards, oldest first. */
function cardIds() {
	return fixture.sqlite
		.prepare("SELECT id FROM tedi_approval_requests ORDER BY rowid")
		.all()
		.map((row) => String(row.id));
}
async function card(index = 0) {
	const id = cardIds()[index];
	const stored = id ? await getApprovalRequestById(fixture.db, id) : undefined;
	if (!stored) throw new Error(`no approval card ${index}`);
	return stored;
}
function auditFor(id: string) {
	const row = fixture.sqlite
		.prepare("SELECT * FROM audit_events WHERE resource_id = ?")
		.get(id) as Record<string, unknown> | undefined;
	return row && { ...row, metadata: JSON.parse(String(row.metadata)) };
}
/** Record a person's (or the platform's) decision on a stored card. */
function decide(
	id: string,
	status: string,
	resolvedBy: string | null,
	payloadPatch: Record<string, unknown> = {},
) {
	fixture.sqlite
		.prepare(
			"UPDATE tedi_approval_requests SET status = ?, resolved_by = ?, resolved_at = created_at, payload = json_patch(payload, ?) WHERE id = ?",
		)
		.run(status, resolvedBy, JSON.stringify(payloadPatch), id);
}
async function consumedAt(index = 0) {
	return (await card(index)).payload.consumedAt;
}
function setOrganizationMetadata(
	metadata: NonNullable<typeof organizations.$inferInsert.metadata>,
) {
	fixture.sqlite
		.prepare("UPDATE organizations SET metadata = ? WHERE id = ?")
		.run(JSON.stringify(metadata), input.organizationId);
}
beforeEach(() => {
	vi.clearAllMocks();
	fixture = createApiSqliteFixture();
	fixture.seed(organizations, [
		{ id: input.organizationId, name: "Example", slug: "example" },
		{ id: "org-2", name: "Other", slug: "other" },
		{ id: "target", name: "Target", slug: "target" },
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
		setOrganizationMetadata({ sensitiveDataEgressApproval: true });
		mocks.latch.mockResolvedValue({
			known: true,
			active: true,
			latch: { latchedAt: binding.latchedAt },
		});
		const result = await client().requestOwnerToolApproval(fetchInput);
		decide(result.approvalRequestId, "approved", "owner-1");
		return { ...fetchInput, approvalRequestId: result.approvalRequestId };
	}
	it("stores the URL and retained lock in the existing audited approval card", async () => {
		const retry = await seed();
		const stored = await card();
		expect(stored.description).toContain("Fetch https://example.com/page once");
		expect(stored.description).toContain("lock stays on");
		expect(auditFor(stored.id)?.metadata.sensitiveDataEgress).toEqual(binding);
		expect(await client().requestOwnerToolApproval(retry)).toMatchObject({
			approved: true,
		});
		expect(await consumedAt()).toEqual(expect.any(String));
	});
	it.each(["disabled", "ended", "relatched", "foreign run", "URL changed"])(
		"does not consume an approval after %s",
		async (condition) => {
			const retry = await seed();
			if (condition === "disabled") setOrganizationMetadata({});
			if (condition === "ended")
				mocks.latch.mockResolvedValue({
					known: true,
					active: false,
					latch: { latchedAt: binding.latchedAt },
				});
			if (condition === "relatched")
				mocks.latch.mockResolvedValue({
					known: true,
					active: true,
					latch: { latchedAt: "later" },
				});
			if (condition === "foreign run")
				mocks.latch.mockResolvedValue({ known: false, latch: null });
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
	it("refuses another organization than the gateway names", async () => {
		await expect(
			client().resolveOwnerSkillStart({
				organizationId: "org-2",
				userId: "owner-1",
				skillId: "skill-1",
			}),
		).rejects.toThrow(/does not match the gateway context/);
	});
	it("parks nothing for a skill the API would refuse", async () => {
		mocks.skill.mockResolvedValue(undefined);
		await expect(client().requestOwnerToolApproval(skillStart)).rejects.toThrow(
			/Skill not found/,
		);
		expect(cardIds()).toEqual([]);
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
		decide(first.approvalRequestId, "approved", "user:owner-1");
		expect(
			await client().requestOwnerToolApproval({
				...enrollment,
				approvalRequestId: first.approvalRequestId,
			}),
		).toMatchObject({ approved: true });
		expect(cardIds()).toHaveLength(1);
		expect(await consumedAt()).toEqual(expect.any(String));
		// A run whose credential never reached the machine leaves the request
		// consumed; the same call still resolves to the identity until expiry.
		const resume = {
			...enrollment,
			approvalRequestId: first.approvalRequestId,
		};
		expect(await client().requestOwnerToolApproval(resume)).toMatchObject({
			approved: true,
			status: "consumed",
		});
		fixture.sqlite.exec(
			"UPDATE tedi_approval_requests SET expires_at = created_at",
		);
		expect(await client().requestOwnerToolApproval(resume)).toMatchObject({
			approved: false,
			status: "consumed",
		});
		expect(cardIds()).toHaveLength(1);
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
	it("reports terminal enrollment requests without consuming them", async () => {
		const first = await client().requestOwnerToolApproval(ownMachineEnrollment);
		const { expiresAt } = await card();
		const resume = {
			...ownMachineEnrollment,
			approvalRequestId: first.approvalRequestId,
		};
		const setExpiry = (value: string) =>
			fixture.sqlite
				.prepare("UPDATE tedi_approval_requests SET expires_at = ?")
				.run(value);
		for (const [status, arrange] of [
			["expired", () => setExpiry("2000-01-01T00:00:00.000Z")],
			[
				"rejected",
				() => {
					setExpiry(expiresAt);
					decide(first.approvalRequestId, "rejected", "user:owner-1");
				},
			],
			[
				"missing",
				() => fixture.sqlite.exec("DELETE FROM tedi_approval_requests"),
			],
		] as const) {
			if (status === "missing") expect(await consumedAt()).toBeUndefined();
			arrange();
			expect(await client().requestOwnerToolApproval(resume)).toMatchObject({
				approved: false,
				approvalRequestId: first.approvalRequestId,
				status,
			});
		}
		expect(cardIds()).toEqual([]);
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
			{
				status: "active",
				credentialBindingType: "aih_m2m",
				createdByType: "user",
				createdById: "owner-1",
				metadata: { provisionedBy: "tedix-cli" },
				allowedScopes: ["mcp:work.read", "mcp:observe.read"],
			},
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
					{
						status: "active",
						credentialBindingType: "aih_m2m",
						createdByType: "user",
						createdById: "owner-1",
						metadata: { provisionedBy: "tedix-cli" },
						allowedScopes: ["mcp:observe.read"],
					},
				]),
		],
		[
			"a machine that has gone quiet",
			() =>
				mocks.machines.mockResolvedValue([
					{
						machineName: "Dev Mac",
						executors: ["t3"],
						lastSeenAt: "2026-01-01T00:00:00.000Z",
						cliVersion: null,
						machineTools: [],
						online: false,
					},
				]),
		],
	])("still asks a person for %s", async (_label, arrange) => {
		ownerMachine();
		arrange();
		await expect(
			client().requestOwnerToolApproval(ownMachineEnrollment),
		).resolves.toMatchObject({ approved: false, status: "pending" });
	});
	it("still asks a person when the organization does not run approvals in Auto mode", async () => {
		ownerMachine();
		setOrganizationMetadata({ defaultApprovalMode: "review" });
		await expect(
			client().requestOwnerToolApproval(ownMachineEnrollment),
		).resolves.toMatchObject({ approved: false, status: "pending" });
	});
	it("still asks a person when an enrollment names no machine", async () => {
		ownerMachine();
		await expect(
			client().requestOwnerToolApproval({
				...ownMachineEnrollment,
				args: {
					...ownMachineEnrollment.args,
					metadata: { provisionedBy: "tedix-cli" },
				},
			}),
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
		expect(cardIds()).toHaveLength(1);
	});
	it("decides an identical parked enrollment under the Auto rule instead of reporting it pending", async () => {
		mocks.machines.mockResolvedValue([]);
		const first = await client().requestOwnerToolApproval(ownMachineEnrollment);

		ownerMachine();
		const retry = await client().requestOwnerToolApproval(ownMachineEnrollment);
		expect(retry).toMatchObject({
			approved: true,
			status: "consumed",
			approvalRequestId: first.approvalRequestId,
		});
		expect(await card()).toMatchObject({
			status: "approved",
			resolvedBy: "policy",
			payload: { consumedAt: expect.any(String) },
		});
		expect(cardIds()).toHaveLength(1);
	});
	it("leaves a parked enrollment pending when the Auto rule does not hold", async () => {
		const first = await client().requestOwnerToolApproval(ownMachineEnrollment);

		const retry = await client().requestOwnerToolApproval({
			...ownMachineEnrollment,
			approvalRequestId: first.approvalRequestId,
		});
		expect(retry).toMatchObject({ approved: false, status: "pending" });
		expect(await card()).toMatchObject({ status: "pending", resolvedBy: null });
	});

	it("creates an audited pending request in the existing OS queue", async () => {
		const result = await client().requestOwnerToolApproval(input);
		expect(result).toMatchObject({ approved: false, status: "pending" });
		expect(result.url).toContain(
			`/work?tab=needs-you&type=approvals&approval=${result.approvalRequestId}`,
		);
		expect(await card()).toMatchObject({
			id: result.approvalRequestId,
			status: "pending",
			actionType: "mcp.tool_call",
			payload: { initiatedByUserId: "owner-1", args: input.args },
		});
		expect(auditFor(result.approvalRequestId)).toMatchObject({
			actor_id: "owner-1",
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
		expect(cardIds()).toEqual([]);
	});
	// Live 24 Oct 2026: withServiceAuth leaves context.organizationId unset, so
	// every production request was refused as an organization mismatch.
	function headerOnlyClient(orgHeader: string) {
		return createRouterClient(procedures, {
			context: {
				authType: "service-binding",
				db: fixture.db,
				env: { ENVIRONMENT: "production" },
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
		expect(mocks.member).toHaveBeenCalledWith(
			expect.anything(),
			"target",
			input.userId,
		);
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
			expect(cardIds()).toEqual([]);
		},
	);
	it("takes the gateway organization from the service-binding header", async () => {
		await expect(
			headerOnlyClient("org-1").requestOwnerToolApproval(input),
		).resolves.toMatchObject({ approved: false, status: "pending" });
		expect(cardIds()).toHaveLength(1);
	});
	it("refuses an approval for another organization than the header names", async () => {
		await expect(
			headerOnlyClient("org-2").requestOwnerToolApproval(input),
		).rejects.toThrow(/does not match the gateway context/);
		expect(cardIds()).toEqual([]);
	});
	it("requires a trusted service binding", async () => {
		await expect(
			client("user").requestOwnerToolApproval(input),
		).rejects.toThrow();
		expect(cardIds()).toEqual([]);
	});
	async function seed(status = "approved") {
		const result = await client().requestOwnerToolApproval(input);
		decide(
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
	it("does not consume an approval with an invalid policy binding", async () => {
		const bound = {
			...input,
			target: { ...input.target, tenantPolicyBinding: {} },
		};
		const result = await client().requestOwnerToolApproval(bound);
		decide(result.approvalRequestId, "approved", "owner-1");
		await expect(
			client().requestOwnerToolApproval({
				...bound,
				approvalRequestId: result.approvalRequestId,
			}),
		).rejects.toThrow(/policy binding is invalid/);
		expect(await consumedAt()).toBeUndefined();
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
		decide(created.approvalRequestId, "approved", "owner-1");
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
	it("consumes a renamed RPC call only for the same endpoint and arguments", async () => {
		const call = {
			...input,
			toolId: "cto__update_project",
			target: {
				transport: "rpc",
				endpoint: "projects/update",
				configHash: "original",
			},
		};
		const created = await client().requestOwnerToolApproval(call);
		decide(created.approvalRequestId, "approved", "owner-1");
		const retry = {
			...call,
			toolId: "tedix__update_projects",
			approvalRequestId: created.approvalRequestId,
		};
		await expect(
			client().requestOwnerToolApproval({
				...retry,
				args: { body: "changed" },
			}),
		).rejects.toThrow(/arguments differ/);
		await expect(
			client().requestOwnerToolApproval({
				...retry,
				target: { transport: "rpc", endpoint: "projects/delete" },
			}),
		).rejects.toThrow(/target differ/);
		expect(await consumedAt()).toBeUndefined();
		await expect(
			client().requestOwnerToolApproval(retry),
		).resolves.toMatchObject({ approved: true, status: "consumed" });
	});
	// The platform replays a `connect` approval on the organization gateway,
	// where the same tool carries no mount prefix and a different config hash.
	it.each([
		{ appSlug: "example-unified", toolId: "send" },
		{ appSlug: "example-unified", toolId: "mail__send" },
	])(
		"consumes the same call reached through another mount %j",
		async (patch) => {
			const retry = await seed();
			expect(
				await client().requestOwnerToolApproval({ ...retry, ...patch }),
			).toMatchObject({ approved: true, status: "consumed" });
			expect(await consumedAt()).toEqual(expect.any(String));
		},
	);
	it("binds dispatch across mounts before consuming approval", async () => {
		const call = {
			...input,
			target: { ...input.target, dispatchHash: "reviewed" },
		};
		const created = await client().requestOwnerToolApproval(call);
		decide(created.approvalRequestId, "approved", "owner-1");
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
	it("requires legacy receipts to retain their original config hash", async () => {
		const retry = await seed();
		await expect(
			client().requestOwnerToolApproval({
				...retry,
				target: { ...retry.target, configHash: "changed", dispatchHash: "new" },
			}),
		).rejects.toThrow(/target differ/);
		expect(await consumedAt()).toBeUndefined();
		await expect(
			client().requestOwnerToolApproval({
				...retry,
				target: { ...retry.target, dispatchHash: "new" },
			}),
		).resolves.toMatchObject({ approved: true, status: "consumed" });
	});
	it("refuses a mount-prefixed name of a different tool", async () => {
		const retry = await seed();
		await expect(
			client().requestOwnerToolApproval({ ...retry, toolId: "mail__delete" }),
		).rejects.toThrow(/tool differ/);
	});
	// Consumption precedes every run, so a used approval always carries it.
	const usedAt = "2026-10-28T11:00:00.000Z";
	it.each([
		["consumed", { consumedAt: usedAt }],
		[
			"executed",
			{ consumedAt: usedAt, execution: { status: "executed", startedAt: "x" } },
		],
		[
			"failed",
			{ consumedAt: usedAt, execution: { status: "failed", startedAt: "x" } },
		],
	])("reports an approval already used as %s", async (status, extra) => {
		const retry = await seed();
		decide(retry.approvalRequestId, "approved", "owner-1", extra);
		expect(await client().requestOwnerToolApproval(retry)).toMatchObject({
			approved: false,
			status,
		});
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
		expect(auditFor(result.approvalRequestId)).toMatchObject({
			action: "approval.approved",
			actor_type: "tedi",
			metadata: { resolvedBy: "policy" },
		});
		await expect(
			client().recordPolicyToolApproval({
				organizationId: "org-2",
				appSlug: "example-unified",
				toolId: "add_work_item_comment",
				reason: "Work items run without approval (platform default)",
				operationId: "work_items",
			}),
		).rejects.toThrow(/does not match the gateway context/);
		expect(cardIds()).toHaveLength(1);
	});
	it("accepts the OS user-prefixed approver identity", async () => {
		const retry = await seed();
		decide(retry.approvalRequestId, "approved", "user:owner-1");
		expect(await client().requestOwnerToolApproval(retry)).toMatchObject({
			approved: true,
		});
		expect(mocks.member).toHaveBeenLastCalledWith(
			expect.anything(),
			"org-1",
			"owner-1",
		);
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
		},
		args: { items: [{ label: "Home", url: "/" }] },
	};
	function seedWork(version: number) {
		fixture.sqlite
			.prepare(
				"INSERT INTO work_items(id,org_id,title,disposition,accountable_owner_type,accountable_owner_id,created_at,version,admission_spec_revision) VALUES(?,'org-1','Approval','accepted','user','owner-1','2026-11-21',?,'test')",
			)
			.run(workItemId, version);
	}
	beforeEach(() => {
		mocks.agent.mockResolvedValue({
			principal: {
				credentialBindingType: "api_key",
				credentialBindingId: "machine-client",
			},
			session: { externalSessionKey: "codex:example" },
		});
		mocks.agentWork.mockResolvedValue(admittedWork);
		mocks.work.mockResolvedValue({
			id: workItemId,
			version: 4,
			disposition: "accepted",
		});
	});
	it.each(["api_key", "aih_m2m", "owner_user"])(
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
			expect(auditFor(first.approvalRequestId)).toMatchObject({
				actor_type: "external_agent",
				actor_id: requestingAgent.principalId,
			});
			expect(await client().requestOwnerToolApproval(call)).toMatchObject({
				approvalRequestId: first.approvalRequestId,
				status: "pending",
				approved: false,
			});
			expect(cardIds()).toHaveLength(1);
			expect(await consumedAt()).toBeUndefined();
		},
	);
	it("parks one exact MCP call, allows polling only, and fences human replay to its approver and Work revision", async () => {
		const connected = {
			...call,
			target: {
				transport: "mcp",
				mcpToolName: "menu_set_items",
				mcpServerUrl: "https://builder.example.test/mcp",
				configHash: "config-1",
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
			status: "pending",
			approved: false,
		});
		expect(cardIds()).toHaveLength(1);
		decide(first.approvalRequestId, "approved", "user:owner-1");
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
		seedWork(5);
		// The read saw version 4, but an edit won before the atomic claim.
		expect(
			await client().requestOwnerToolApproval({
				...replay,
				replayUserId: "owner-1",
			}),
		).toMatchObject({ approved: false });
		fixture.sqlite.exec("UPDATE work_items SET version=4");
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
		const next = await client().requestOwnerToolApproval(connected);
		expect(next.approvalRequestId).not.toBe(first.approvalRequestId);
		const nextCard = await card(1);
		expect(nextCard.payload.requestingWorkVersion).toBe(5);
		expect(nextCard.payload.fingerprint).not.toBe(row.payload.fingerprint);
	});
	it("keeps an approved call valid across a Work update that leaves its scope unchanged", async () => {
		const first = await client().requestOwnerToolApproval(call);
		decide(first.approvalRequestId, "approved", "user:owner-1");
		// A restart bumps the version but changes nothing the approval covers.
		seedWork(5);
		mocks.work.mockResolvedValue({
			id: workItemId,
			version: 5,
			disposition: "accepted",
		});
		expect(
			await client().requestOwnerToolApproval({
				...call,
				requestingAgent: undefined,
				userId: "owner-1",
				approvalRequestId: first.approvalRequestId,
			}),
		).toMatchObject({ approved: true });
	});
	it("creates no MCP approval without a qualifying live Attempt", async () => {
		mocks.agentWork.mockResolvedValue(undefined);
		await expect(
			client().requestOwnerToolApproval({
				...call,
				target: { transport: "mcp" },
			}),
		).rejects.toThrow(/live Work Attempt/);
		expect(cardIds()).toEqual([]);
	});
	it("routes to the Work's designated human reviewer", async () => {
		mocks.agentWork.mockResolvedValue({
			...admittedWork,
			reviewerType: "user",
			reviewerId: "reviewer",
		});
		await client().requestOwnerToolApproval(call);
		expect((await card()).payload.approverUserId).toBe("reviewer");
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
		expect(cardIds()).toEqual([]);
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
		expect(cardIds()).toHaveLength(1);
		await client().requestOwnerToolApproval({ ...call, toolId: "other_tool" });
		expect(cardIds()).toHaveLength(2);
		// A Work change the card no longer covers opens a fresh card.
		mocks.work.mockResolvedValue({
			id: workItemId,
			version: 6,
			disposition: "accepted",
			title: "A different outcome",
		});
		const changed = await client().requestOwnerToolApproval(call);
		expect(changed.approvalRequestId).not.toBe(first.approvalRequestId);
		expect(cardIds()).toHaveLength(3);
	});
	it("polls the stored outcome on a successor Attempt without consuming it", async () => {
		const first = await client().requestOwnerToolApproval(call);
		decide(first.approvalRequestId, "approved", "user:owner-1", {
			execution: { status: "executed" },
		});
		mocks.agentWork.mockResolvedValue({
			...admittedWork,
			attemptId: "attempt-2",
		});
		expect(
			await client().requestOwnerToolApproval({
				...call,
				approvalRequestId: first.approvalRequestId,
			}),
		).toMatchObject({ approved: false, status: "executed" });
		expect(await consumedAt()).toBeUndefined();
	});
	it("binds requests to the original Attempt, tool, arguments and target", async () => {
		const first = await client().requestOwnerToolApproval(call);
		const row = await card();
		decide(first.approvalRequestId, "approved", "user:owner-1");
		for (const patch of [
			{ toolId: "different_tool" },
			{ args: { items: [] } },
			{ target: { ...call.target, configHash: "changed" } },
		]) {
			await expect(
				client().requestOwnerToolApproval({
					...call,
					...patch,
					approvalRequestId: first.approvalRequestId,
				}),
			).rejects.toThrow(/different call/);
		}
		mocks.agentWork.mockResolvedValue({
			...admittedWork,
			attemptId: "attempt-2",
		});
		await client().requestOwnerToolApproval(call);
		expect((await card(1)).payload.fingerprint).not.toBe(
			row.payload.fingerprint,
		);
		expect(await consumedAt()).toBeUndefined();
	});
	it("permits only the exact approved stored call to consume once on human replay", async () => {
		seedWork(4);
		const first = await client().requestOwnerToolApproval(call);
		decide(first.approvalRequestId, "approved", "user:owner-1");
		const replay = {
			...call,
			requestingAgent: undefined,
			userId: "owner-1",
			approvalRequestId: first.approvalRequestId,
		};
		await expect(
			client().requestOwnerToolApproval({ ...replay, args: { items: [] } }),
		).rejects.toThrow(/different call/);
		expect(await consumedAt()).toBeUndefined();
		expect(await client().requestOwnerToolApproval(replay)).toMatchObject({
			approved: true,
		});
		expect(await client().requestOwnerToolApproval(replay)).toMatchObject({
			approved: false,
		});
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
			expect(cardIds()).toEqual([]);
		},
	);
	it("does not authorize a non-admin direct call", async () => {
		mocks.member.mockResolvedValue({ role: "member", status: "active" });
		await expect(
			client().requestOwnerToolApproval({ ...input, directUserCall: true }),
		).rejects.toThrow(/owner or admin/);
	});
	it("shows the required role before approval and grants only the active approver", async () => {
		const ownerOnly = {
			...input,
			target: { ...input.target, requiredRole: "owner" },
		};
		const created = await client().requestOwnerToolApproval(ownerOnly);
		expect((await card()).description).toContain(
			"Only an owner can run this tool",
		);
		decide(created.approvalRequestId, "approved", "user:approver-1");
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
	expect(cardIds()).toEqual([]);
});
