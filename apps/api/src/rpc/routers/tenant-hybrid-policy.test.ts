import { createRouterClient } from "@orpc/server";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import type { BaseContext } from "../orpc";
import { userContext } from "../test-context";
import { canonicalDigest } from "../../lib/blueprint-digest";

const mocks = vi.hoisted(() => ({
	tool: vi.fn(),
	member: vi.fn(),
	profile: vi.fn(),
	generations: vi.fn(),
	revisions: vi.fn(),
	sourceCandidates: vi.fn(),
	consumeResult: vi.fn(),
	prepare: vi.fn(),
	consumePreparation: vi.fn(),
	create: vi.fn(),
	createProbeReceipt: vi.fn(),
	machineResult: vi.fn(),
	activeMachine: vi.fn(),
	machineInventory: vi.fn(),
	approval: vi.fn(),
	createApproval: vi.fn(),
	consumeApproval: vi.fn(),
}));
vi.mock("@tedix/db/queries/approval-reads", async (load) => ({
	...(await load<object>()),
	getApprovalRequestById: mocks.approval,
}));
vi.mock("@tedix/db/queries/approvals/create", async (load) => ({
	...(await load<object>()),
	createApprovalRequestWithAudit: mocks.createApproval,
}));
vi.mock("@tedix/db/queries/owner-tool-approvals/consumption", async (load) => ({
	...(await load<object>()),
	consumeOwnerToolApproval: mocks.consumeApproval,
}));
vi.mock("@tedix/db/queries/owner-tool-approvals/lookup", async (load) => ({
	...(await load<object>()),
	findPendingOwnerToolApproval: vi.fn().mockResolvedValue(undefined),
	getApprovalAnchor: vi.fn().mockResolvedValue({ id: "anchor" }),
}));
vi.mock("@tedix/db/queries/organizations/records", async (load) => ({
	...(await load<object>()),
	getOrganizationById: vi
		.fn()
		.mockResolvedValue({ slug: "example", name: "Example" }),
}));
vi.mock("@tedix/db/queries/tools/app-tools", async (load) => ({
	...(await load<object>()),
	getToolByIdForOrganization: mocks.tool,
}));
vi.mock("@tedix/db/queries/member-reads", async (load) => ({
	...(await load<object>()),
	getMemberByUserId: mocks.member,
}));
vi.mock("@tedix/db/queries/tenant-tool-policy", async (load) => {
	const actual =
		await load<typeof import("@tedix/db/queries/tenant-tool-policy")>();
	return {
		...actual,
		findTenantToolPolicySubjectFences: async (db: unknown, scope: unknown) => {
			const rows = (await mocks.revisions(db, scope)) ?? [];
			return rows.map(
				(row: {
					mountDescriptor: unknown;
					id: string;
					revokedAt: string | null;
				}) => ({
					subjectKey: actual.tenantPolicySubjectKey(row.mountDescriptor),
					sequence: 1,
					policyId: row.id,
					policyRowId: row.id,
					revokedAt: row.revokedAt,
				}),
			);
		},
		getProviderIdentityProfile: mocks.profile,
		getTenantToolPolicyResourceGenerations: mocks.generations,
		findTenantToolPolicyRevisions: mocks.revisions,
		findTenantToolPolicyCandidatesBySource: mocks.sourceCandidates,
		createTenantToolPolicyPreparation: mocks.prepare,
		consumeTenantToolPolicyPreparation: mocks.consumePreparation,
		replaceTenantToolPolicy: mocks.create,
	};
});
vi.mock("@tedix/db/queries/provider-probe-receipts", async (load) => ({
	...(await load<object>()),
	consumeProviderProbeResult: mocks.consumeResult,
	createProviderProbeReceipt: mocks.createProbeReceipt,
	consumeMachineProviderProbeResult: mocks.machineResult,
}));
vi.mock(
	"@tedix/db/queries/external-agent-identity/mcp-credentials",
	async (load) => ({
		...(await load<object>()),
		resolveAuthorizedExternalAgentMcpSession: mocks.activeMachine,
	}),
);
vi.mock(
	"@tedix/db/queries/external-agent-identity/mcp-credential-reads",
	async (load) => ({
		...(await load<object>()),
		listMachinePolicyInventoryCandidates: mocks.machineInventory,
	}),
);
import { mcpGovernanceContractRouter } from "./mcp-governance";

const PRINCIPAL = "11111111-1111-4111-8111-111111111111";
const SESSION = "22222222-2222-4222-8222-222222222222";
const RECEIPT = "5e8c7e58-0c4b-474a-8ae0-dbf36612482d";
const CONFIRMATION = "2f26f3e8-bf43-4336-8c25-99976247d801";
const ACCOUNT = "e".repeat(64);
const baseMount = {
	version: 1 as const,
	organizationId: "org",
	rootAppId: "root",
	mountAppIds: ["root", "source"],
	sourceAppId: "source",
	sourceToolRowId: "tool",
	sourceToolId: "write",
	mountedToolId: "write",
};
const mount = {
	...baseMount,
	transport: "mcp" as const,
	upstreamOperation: "write",
	endpointDigest: "a".repeat(64),
	effectiveToolDigest: "b".repeat(64),
	authBindingDigest: "c".repeat(64),
	acceptsEmptyArguments: false,
	providerId: "provider",
	connectionScope: "hybrid" as const,
	credentialPreference: "user-first" as const,
	requestedScopes: [],
};
const probeMount = {
	...mount,
	sourceToolRowId: "probe",
	sourceToolId: "probe",
	mountedToolId: "probe",
	upstreamOperation: "probe",
	effectiveToolDigest: "d".repeat(64),
	acceptsEmptyArguments: true,
};
const tool = { id: "tool", appId: "source", toolId: "write", enabled: true };
const args = { action: "edit" };
const rule = (disposition: string, riskTier: string, blastRadius: string) => ({
	id: "1",
	predicate: {
		version: 1 as const,
		schema: {
			type: "object" as const,
			properties: { action: { type: "string" as const, const: "edit" } },
			required: ["action"],
			additionalProperties: false,
		},
	},
	effect: { disposition, riskTier, blastRadius },
});
const policySet = {
	evaluatorVersion: 1 as const,
	defaultDisposition: "ask" as const,
	rules: [rule("allow", "bounded_write", "single_resource")],
};
const scope = {
	organizationId: "org",
	rootAppId: "root",
	mountedToolId: "write",
};
const source = {
	organizationId: "org",
	rootAppId: "root",
	sourceAppId: "source",
	sourceToolRowId: "tool",
};
const prepareInput = {
	profileId: "profile",
	resultReceiptId: RECEIPT,
	exampleArgs: args,
};
const machineProof = {
	principalId: "principal",
	sessionId: "session",
	clientRecordId: "client-row",
	clientId: "oauth-client",
	mcpServerId: "server",
	accountRevisionDigest: ACCOUNT,
};
let reviewed: Awaited<ReturnType<typeof profile>>;

async function profile() {
	const reviewed = {
		organizationId: "org",
		mount,
		probeMount,
		profile: { version: 1 as const, operation: "probe", selectors: [["id"]] },
		safetyAttestation: "safe_empty_probe",
		resourceGenerationDigest: await canonicalDigest({ mount: [], probe: [] }),
	};
	return {
		...reviewed,
		id: "profile",
		profileDigest: await canonicalDigest(reviewed),
		createdBy: "owner",
		createdAt: "2026-10-30T00:00:00Z",
		revokedAt: null,
	};
}

async function ruleRow(
	id: string,
	mountDescriptor: object,
	set: unknown = policySet,
) {
	const base = {
		organizationId: "org",
		appId: "source",
		rootAppId: "root",
		mountedToolId: "write",
		toolRowId: "tool",
		toolDigest: await canonicalDigest(tool),
		mountDigest: await canonicalDigest(mountDescriptor),
		resourceGenerationDigest: await canonicalDigest([]),
		policySet: set,
	};
	return {
		...base,
		id,
		ruleDigest: await canonicalDigest(base),
		mountDescriptor,
		revokedAt: null as string | null,
	};
}

function ownerClient({
	accountDigest = ACCOUNT,
	fetch = async (request: Request) =>
		request.url.endsWith("/probe-profile")
			? Response.json({ accountRevisionDigest: accountDigest })
			: Response.json({
					descriptor: mount,
					descriptorDigest: await canonicalDigest(mount),
				}),
}: {
	accountDigest?: string;
	fetch?: (request: Request) => Promise<Response>;
} = {}) {
	return createRouterClient(mcpGovernanceContractRouter, {
		context: userContext({
			organizationId: "org",
			userId: "owner",
			sub: "owner",
			claims: { scopes: ["connections.execute"] },
			permissions: ["settings:manage"],
			db: {} as BaseContext["db"],
			env: {
				ENVIRONMENT: "production",
				MCP_SERVICE: { fetch },
			} as CloudflareEnv,
		}),
	});
}
function serviceClient(headers?: Record<string, string>) {
	return createRouterClient(mcpGovernanceContractRouter, {
		context: () =>
			({
				...(headers ? {} : { authType: "service-binding" }),
				organizationId: "org",
				db: {},
				env: { ENVIRONMENT: "production" },
				headers: new Headers({ "X-Service-Binding": "true", ...headers }),
				url: new URL("https://api.test/rpc"),
				rateLimiter: { limit: async () => ({ success: true }) },
			}) as BaseContext,
	});
}
// Identity arrives only as the gateway's headers, as in production.
const kernelClient = (endUser: string, scopes = "connections.execute") =>
	serviceClient({
		"X-Tedix-Kernel": "true",
		"X-Tedix-End-User-Id": endUser,
		"X-Tedix-Tedi-Scopes": scopes,
	});
const machineClient = (principalId = PRINCIPAL, sessionId = SESSION) =>
	serviceClient({
		"X-Tedix-Caller-Type": "mcp-edge-external-agent",
		"X-Tedix-External-Agent-Principal-Id": principalId,
		"X-Tedix-External-Agent-Session-Id": sessionId,
		"X-Tedix-External-Agent-Client-Record-Id": "client",
		"X-Tedix-Tedi-Scopes": "connections.execute",
	});
function saveInput(prepared: {
	preparationId: string;
	descriptorDigest: string;
}) {
	mocks.consumePreparation.mockResolvedValue(
		mocks.prepare.mock.calls.at(-1)![1],
	);
	return {
		preparationId: prepared.preparationId,
		expectedDescriptorDigest: prepared.descriptorDigest,
		exampleArgs: args,
		policySet,
	};
}
function approveAs(saved: object, resolvedBy: string) {
	mocks.approval.mockResolvedValue({
		...saved,
		status: "approved",
		resolvedBy,
	});
}

beforeEach(async () => {
	vi.clearAllMocks();
	reviewed = await profile();
	mocks.profile.mockResolvedValue(reviewed);
	mocks.tool.mockResolvedValue(tool);
	mocks.member.mockResolvedValue({ status: "active", role: "owner" });
	mocks.generations.mockResolvedValue([]);
	mocks.activeMachine.mockResolvedValue({
		credential: { mcpServerId: "server" },
	});
	mocks.prepare.mockImplementation(async (_db, row) => row);
	mocks.create.mockImplementation(async (_db, row) => ({
		...row,
		revokedAt: null,
	}));
});

describe("profile-bound tenant policy", () => {
	it("lists only independently verified active machine registrations for owners", async () => {
		const machine = {
			principalId: "principal",
			sessionId: "session",
			clientRecordId: "client",
		};
		mocks.machineInventory.mockResolvedValue([
			machine,
			{ principalId: "stale", sessionId: "ended", clientRecordId: "old" },
		]);
		mocks.activeMachine.mockImplementation(async (_db, input) =>
			input.principalId === "principal"
				? {
						principal: { id: "principal", displayName: "Agent" },
						session: { id: "session" },
						credential: { clientRecordId: "client", mcpServerId: "server" },
					}
				: null,
		);
		expect(await ownerClient().listMachinePolicyInventory()).toEqual({
			items: [{ ...machine, principalName: "Agent", mcpServerId: "server" }],
		});
		mocks.member.mockResolvedValue({ status: "active", role: "member" });
		await expect(ownerClient().listMachinePolicyInventory()).rejects.toThrow();
	});
	it("bounds inventory resolution concurrency and preserves item order for 100 candidates", async () => {
		const candidates = Array.from({ length: 100 }, (_, index) => ({
			principalId: `principal-${index}`,
			sessionId: `session-${index}`,
			clientRecordId: `client-${index}`,
		}));
		const staleCandidate = candidates[49]!;
		mocks.machineInventory.mockResolvedValue(candidates);
		let inFlight = 0;
		let peakInFlight = 0;
		mocks.activeMachine.mockImplementation(async (_db, input) => {
			inFlight++;
			peakInFlight = Math.max(peakInFlight, inFlight);
			await Promise.resolve();
			inFlight--;
			if (input.sessionId === staleCandidate.sessionId) return null;
			return {
				principal: { id: input.principalId, displayName: "Agent" },
				session: { id: input.sessionId },
				credential: {
					clientRecordId: input.clientRecordId,
					mcpServerId: "server",
				},
			};
		});

		expect(await ownerClient().listMachinePolicyInventory()).toEqual({
			items: candidates
				.filter((candidate) => candidate !== staleCandidate)
				.map((candidate) => ({
					...candidate,
					principalName: "Agent",
					mcpServerId: "server",
				})),
		});
		expect(mocks.activeMachine).toHaveBeenCalledTimes(100);
		expect(peakInFlight).toBeLessThanOrEqual(10);
	});
	it("allows an owner-selected machine principal across independently verified sessions", async () => {
		mocks.machineResult.mockResolvedValue(machineProof);
		const prepared = await ownerClient().prepareMachineTenantToolPolicy({
			...prepareInput,
			subjectScope: "principal",
		});
		expect(prepared.descriptor.subject).toEqual({
			scope: "principal",
			principalId: "principal",
			mcpServerId: "server",
		});
		mocks.machineResult.mockResolvedValue({
			...machineProof,
			sessionId: "session-two",
			clientRecordId: "client-two",
			clientId: "oauth-two",
		});
		const saved = await ownerClient().createTenantToolPolicy({
			...saveInput(prepared),
			machineConfirmationReceiptId: CONFIRMATION,
		});
		expect(saved.policy.mountDescriptor).toMatchObject({
			kind: "machine",
			subject: { scope: "principal", principalId: "principal" },
		});
	});
	it("requires two matching tenant-machine proofs and a separate active owner attestation", async () => {
		mocks.machineResult.mockResolvedValue(machineProof);
		const prepared =
			await ownerClient().prepareMachineTenantToolPolicy(prepareInput);
		expect(prepared.descriptor).toMatchObject({
			kind: "machine",
			ownerUserId: "owner",
			credentialScope: "tenant",
			subject: {
				principalId: "principal",
				sessionId: "session",
				clientRecordId: "client-row",
			},
		});
		const input = {
			...saveInput(prepared),
			machineConfirmationReceiptId: CONFIRMATION,
		};
		mocks.machineResult.mockResolvedValue({
			...machineProof,
			accountRevisionDigest: "f".repeat(64),
		});
		await expect(ownerClient().createTenantToolPolicy(input)).rejects.toThrow(
			/Machine identity or account changed/,
		);
		expect(mocks.create).not.toHaveBeenCalled();
		mocks.machineResult.mockResolvedValue(machineProof);
		const saved = await ownerClient().createTenantToolPolicy(input);
		expect(saved.policy.mountDescriptor).toMatchObject({
			kind: "machine",
			ownerUserId: "owner",
			credentialScope: "tenant",
		});
	});
	it("binds a one-use proof to requester, profile and arguments, then re-probes the account before saving", async () => {
		mocks.consumeResult.mockResolvedValue({ accountRevisionDigest: ACCOUNT });
		const prepared =
			await ownerClient().prepareHybridTenantToolPolicy(prepareInput);
		expect(prepared.descriptor).toMatchObject({
			kind: "profile",
			actorUserId: "owner",
			profileDigest: reviewed.profileDigest,
			accountRevisionDigest: ACCOUNT,
		});
		expect(mocks.consumeResult).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				organizationId: "org",
				actorUserId: "owner",
				profileId: "profile",
				profileDigest: reviewed.profileDigest,
				argsDigest: await canonicalDigest(args),
			}),
		);
		const create = saveInput(prepared);
		await expect(
			ownerClient({ accountDigest: "f".repeat(64) }).createTenantToolPolicy(
				create,
			),
		).rejects.toThrow(/Connection account changed since review/);
		expect(mocks.create).not.toHaveBeenCalled();
		const result = await ownerClient().createTenantToolPolicy(create);
		expect(result.policy.policySet).toEqual(policySet);
	});
	it("returns a candidate only for the exact bound actor and current policy", async () => {
		const descriptor = {
			kind: "profile" as const,
			mount,
			actorUserId: "owner",
			profileId: "profile",
			profileDigest: reviewed.profileDigest,
			accountRevisionDigest: ACCOUNT,
		};
		const row = await ruleRow("rule", descriptor);
		mocks.revisions.mockResolvedValue([row]);
		const service = serviceClient();
		const candidate = async (actorUserId: string, input: object = args) =>
			(
				await service.resolveTenantPolicyCandidate({
					...scope,
					actorUserId,
					args: input,
				})
			).candidate;
		const discovery = (actorUserId: string) =>
			service.resolveTenantPolicyDiscovery({ ...scope, actorUserId });
		expect(await candidate("owner")).toMatchObject({
			revisionId: "rule",
			descriptorDigest: row.mountDigest,
		});
		expect(await candidate("another")).toBeNull();
		expect(await discovery("owner")).toEqual({ potential: true });
		expect(await discovery("another")).toEqual({ potential: false });
		const replayArgs = {};
		const binding = {
			descriptor,
			descriptorDigest: row.mountDigest,
			revisionId: "rule",
			ruleDigest: (await candidate("owner", replayArgs))!.ruleDigest,
		};
		const approved = {
			id: CONFIRMATION,
			orgId: "org",
			actionType: "mcp.tool_call",
			status: "approved",
			resolvedBy: "user:owner",
			expiresAt: "2999-01-01T00:00:00.000Z",
			payload: {
				kind: "mcp_tool_call",
				initiatedByUserId: "owner",
				target: { tenantPolicyBinding: binding },
				args: replayArgs,
			},
		};
		mocks.approval.mockResolvedValue(approved);
		const replay = kernelClient("owner");
		const replayInput = {
			organizationId: "org",
			approvalRequestId: CONFIRMATION,
			args: replayArgs,
		};
		expect(await replay.prepareOwnerPolicyReplay(replayInput)).toMatchObject({
			binding,
			probeReceiptId: expect.any(String),
		});
		expect(mocks.createProbeReceipt).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ actorUserId: "owner", profileId: "profile" }),
		);
		await expect(
			replay.prepareOwnerPolicyReplay({ ...replayInput, args }),
		).rejects.toThrow();
		await expect(
			kernelClient("other").prepareOwnerPolicyReplay(replayInput),
		).rejects.toThrow();
		await expect(
			kernelClient("owner", "connections.read").prepareOwnerPolicyReplay(
				replayInput,
			),
		).rejects.toThrow();
		mocks.approval.mockResolvedValueOnce({
			...approved,
			payload: { ...approved.payload, target: {} },
		});
		expect(await replay.prepareOwnerPolicyReplay(replayInput)).toBeNull();
		mocks.revisions.mockResolvedValue([
			{ ...row, revokedAt: "2026-10-30T00:00:00Z" },
		]);
		await expect(
			replay.prepareOwnerPolicyReplay(replayInput),
		).rejects.toThrow();
	});
	it("discovers only current machine rules for an authorized subject", async () => {
		const descriptor = {
			kind: "machine" as const,
			mount,
			ownerUserId: "owner",
			profileId: "profile",
			profileDigest: reviewed.profileDigest,
			accountRevisionDigest: ACCOUNT,
			credentialScope: "tenant" as const,
			subject: {
				scope: "principal" as const,
				principalId: PRINCIPAL,
				mcpServerId: "server",
			},
		};
		const row = await ruleRow("rule", descriptor);
		mocks.revisions.mockResolvedValue([row]);
		mocks.sourceCandidates.mockResolvedValue([row]);
		const client = machineClient();
		expect(await client.resolveMachinePolicyDiscovery(source)).toEqual({
			potential: true,
		});
		const sourceOnly = {
			organizationId: "org",
			sourceAppId: "source",
			sourceToolRowId: "tool",
			args,
		};
		const anyRoot = async (input = sourceOnly) =>
			(await client.resolveMachinePolicyAnyRoot(input)).candidate;
		expect(await anyRoot()).toMatchObject({ revisionId: "rule" });
		const sessionDescriptor = {
			...descriptor,
			subject: {
				scope: "session" as const,
				principalId: PRINCIPAL,
				mcpServerId: "server",
				sessionId: SESSION,
				clientRecordId: "client",
				clientId: "oauth-client",
			},
		};
		const sessionRule = (set: unknown) =>
			ruleRow("session-rule", sessionDescriptor, set);
		let sessionRow = await sessionRule({
			...policySet,
			rules: [rule("deny", "bounded_write", "single_resource")],
		});
		const subjectKey = (kind: string, ...rest: string[]) =>
			JSON.stringify([kind, PRINCIPAL, "server", ...rest]);
		mocks.revisions.mockImplementation(async (_db, scope) =>
			scope.subjectKey === subjectKey("machine-principal")
				? [row]
				: scope.subjectKey === subjectKey("machine-session", SESSION, "client")
					? [sessionRow]
					: [row, sessionRow],
		);
		mocks.sourceCandidates.mockImplementation(async () => [row, sessionRow]);
		const overlapping = await anyRoot();
		expect(overlapping?.effect?.disposition).toBe("deny");
		sessionRow = await sessionRule({
			...policySet,
			rules: [
				policySet.rules[0]!,
				{ ...rule("ask", "high_impact_write", "tenant"), id: "high-ask" },
			],
		});
		const higher = await anyRoot();
		expect(higher?.effect).toMatchObject({
			disposition: "ask",
			riskTier: "high_impact_write",
			blastRadius: "tenant",
		});
		// Machine approvals bind this digest, so a session rule change must change it.
		expect(higher?.ruleDigest).not.toBe(overlapping?.ruleDigest);
		sessionRow = await sessionRule({
			...policySet,
			rules: [
				{
					...rule("allow", "external_side_effect", "external_system"),
					id: "external",
					predicate: {
						version: 1 as const,
						schema: {
							type: "object",
							properties: {},
							additionalProperties: true,
						},
					},
				},
			],
		});
		expect(await anyRoot({ ...sourceOnly, args: {} })).toBeNull();
		sessionRow = { ...sessionRow, revokedAt: "2026-10-30T00:00:00Z" };
		expect(await anyRoot()).toBeNull();
		mocks.revisions.mockResolvedValue([row]);
		mocks.sourceCandidates.mockResolvedValue([
			row,
			{ ...row, id: "another-root", rootAppId: "other" },
		]);
		expect(await anyRoot()).toBeNull();
		mocks.sourceCandidates.mockResolvedValue([row]);
		const call = {
			organizationId: "org",
			descriptor,
			descriptorDigest: row.mountDigest,
			revisionId: "rule",
			ruleDigest: (await anyRoot({ ...sourceOnly, args: {} }))!.ruleDigest,
			args: {},
		};
		const parked = await client.requestMachineToolApproval(call);
		const saved = mocks.createApproval.mock.calls.at(-1)![1];
		expect(saved.payload.kind).toBe("mcp_machine_tool_call");
		approveAs(saved, "user:owner");
		mocks.consumeApproval
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(false);
		const retry = { ...call, approvalRequestId: parked.approvalRequestId };
		const consumed = await client.requestMachineToolApproval(retry);
		expect(consumed.approved).toBe(true);
		// What the approver saw: the stored card text and call identity.
		expect(consumed.evidence).toEqual({
			approverId: "owner",
			approvedAt: expect.any(String),
			presentedHash: await canonicalDigest({
				description: saved.description,
				presentation: "machine_request.v1",
				toolId: call.descriptor.mount.sourceToolId,
				principalId: saved.payload.principalId,
				argsDigest: await canonicalDigest(saved.payload.args),
			}),
		});
		expect((await client.requestMachineToolApproval(retry)).approved).toBe(
			false,
		);
		await expect(
			client.requestMachineToolApproval({ ...retry, args }),
		).rejects.toThrow();
		approveAs(saved, "policy");
		expect((await client.requestMachineToolApproval(retry)).approved).toBe(
			false,
		);
		approveAs(saved, "user:owner");
		await expect(
			machineClient(
				"33333333-3333-4333-8333-333333333333",
			).requestMachineToolApproval(retry),
		).rejects.toThrow();
		await expect(
			machineClient(
				undefined,
				"44444444-4444-4444-8444-444444444444",
			).requestMachineToolApproval(retry),
		).rejects.toThrow();
		mocks.activeMachine.mockResolvedValue(null);
		expect(await client.resolveMachinePolicyDiscovery(source)).toEqual({
			potential: false,
		});
	});
	const nativeMount = {
		...baseMount,
		transport: "rpc" as const,
		endpoint: "work/example",
		effectiveToolDigest: "a".repeat(64),
	};

	it.each([
		["invalid JSON", () => new Response("{")],
		["null envelope", () => Response.json(null)],
		["invalid descriptor", () => Response.json({ descriptor: {} })],
		[
			"mismatched identity",
			async () => {
				const descriptor = { ...nativeMount, mountedToolId: "other" };
				return Response.json({
					descriptor,
					descriptorDigest: await canonicalDigest(descriptor),
				});
			},
		],
		[
			"mismatched digest",
			() =>
				Response.json({
					descriptor: nativeMount,
					descriptorDigest: "b".repeat(64),
				}),
		],
	] as const)(
		"returns SERVICE_UNAVAILABLE for prepare-native with %s",
		async (_case, reply) => {
			const owner = ownerClient({ fetch: async () => reply() });
			await expect(
				owner.prepareNativeRpcPolicy({
					rootAppId: nativeMount.rootAppId,
					mountedToolId: nativeMount.mountedToolId,
					principalId: PRINCIPAL,
					sessionId: SESSION,
					clientRecordId: "client",
					exampleArgs: args,
				}),
			).rejects.toMatchObject({ code: "SERVICE_UNAVAILABLE" });
		},
	);

	it("binds native RPC rules to the reviewed mount and verified machine", async () => {
		let effectiveMount = nativeMount;
		const owner = ownerClient({
			fetch: async () =>
				Response.json({
					descriptor: effectiveMount,
					descriptorDigest: await canonicalDigest(effectiveMount),
				}),
		});
		mocks.activeMachine.mockResolvedValue({
			principal: { id: PRINCIPAL },
			credential: { mcpServerId: "server" },
		});
		const prepared = await owner.prepareNativeRpcPolicy({
			rootAppId: "root",
			mountedToolId: "write",
			principalId: PRINCIPAL,
			sessionId: SESSION,
			clientRecordId: "client",
			exampleArgs: args,
		});
		const create = saveInput(prepared);
		effectiveMount = { ...nativeMount, endpoint: "work/changed" };
		await expect(owner.createTenantToolPolicy(create)).rejects.toThrow(
			/changed since review/,
		);
		effectiveMount = nativeMount;
		await owner.createTenantToolPolicy(create);
		const row = {
			...mocks.create.mock.calls.at(-1)![1],
			id: "rule",
			revokedAt: null,
		};
		mocks.revisions.mockResolvedValue([row]);
		mocks.sourceCandidates.mockResolvedValue([row]);
		const gateway = machineClient();
		const input = { ...source, args };
		expect(
			(await gateway.resolveNativeRpcPolicyCandidate(input)).candidate,
		).toMatchObject({ revisionId: "rule" });
		const call = {
			organizationId: "org",
			descriptor: prepared.descriptor,
			descriptorDigest: prepared.descriptorDigest,
			revisionId: "rule",
			ruleDigest: (
				await gateway.resolveNativeRpcPolicyCandidate({ ...input, args: {} })
			).candidate!.ruleDigest,
			args: {},
		};
		const parked = await gateway.requestNativeMachineToolApproval(call);
		approveAs(mocks.createApproval.mock.calls.at(-1)![1], "user:owner");
		mocks.consumeApproval
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(false);
		const retry = { ...call, approvalRequestId: parked.approvalRequestId };
		expect(
			(await gateway.requestNativeMachineToolApproval(retry)).approved,
		).toBe(true);
		expect(
			(await gateway.requestNativeMachineToolApproval(retry)).approved,
		).toBe(false);
		await expect(
			machineClient(
				undefined,
				"55555555-5555-4555-8555-555555555555",
			).requestNativeMachineToolApproval(retry),
		).rejects.toThrow();
		await expect(
			gateway.requestNativeMachineToolApproval({ ...retry, args }),
		).rejects.toThrow();
		mocks.activeMachine.mockResolvedValue(null);
		await expect(
			gateway.requestNativeMachineToolApproval(call),
		).rejects.toThrow();
		expect(
			(await gateway.resolveNativeRpcPolicyCandidate(input)).candidate,
		).toBeNull();
	});
});
