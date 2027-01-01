import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
/**
 * MCP Governance Contract
 *
 * Internal, service-binding-only surface for the MCP tool-approval grant
 * layer. `apps/mcp` has no general `@tedix/db` access (root `AGENTS.md`'s MCP
 * Platform invariant), so this is how the destructive-tool approval gate
 * resolves a durable grant in one round trip instead of querying D1 directly
 * — mirrors `tedis.listRuntimeMetaBySlugs`.
 */

import { oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import { WorkspaceStandingDispatchSchema } from "../schemas/workspace-connection-read";
import { signedInOnly } from "../utils/signed-in-route";
import * as z from "zod";
import {
	CreateProviderIdentityProfileInputSchema,
	PrepareProviderIdentityProfileInputSchema,
	PrepareProviderIdentityProfileResponseSchema,
	ProviderIdentityProfileSchema,
} from "../schemas/provider-identity-profile";
import {
	ProbeProviderIdentityProfileInputSchema,
	ProbeProviderIdentityProfileResponseSchema,
	RedeemProviderIdentityProbeInputSchema,
	RedeemProviderIdentityProbeResponseSchema,
	RecordMachineProviderProbeInputSchema,
	MachineProviderProbeListSchema,
	PrepareMachineIdentityProbeInputSchema,
	RedeemMachineIdentityProbeResponseSchema,
} from "../schemas/provider-probe-receipt";
import {
	CreateTenantToolPolicyInputSchema,
	PrepareTenantToolPolicyInputSchema,
	PrepareTenantToolPolicyResponseSchema,
	PrepareHybridTenantToolPolicyInputSchema,
	PrepareHybridTenantToolPolicyResponseSchema,
	PrepareMachineTenantToolPolicyInputSchema,
	PrepareMachineTenantToolPolicyResponseSchema,
	PrepareNativeRpcPolicyInputSchema,
	PrepareNativeRpcPolicyResponseSchema,
	MachinePolicyInventorySchema,
	ResolveTenantToolPolicyInputSchema,
	ResolveTenantToolPolicyResponseSchema,
	ResolveTenantPolicyCandidateInputSchema,
	ResolveTenantPolicyDiscoveryInputSchema,
	ResolveTenantPolicyDiscoveryResponseSchema,
	ResolveMachinePolicyCandidateInputSchema,
	ResolveMachinePolicyDiscoveryInputSchema,
	ResolveMachinePolicyCandidateResponseSchema,
	ResolveNativeRpcPolicyCandidateResponseSchema,
	ResolveMachinePolicyAnyRootInputSchema,
	ResolveTenantPolicyOrganizationPresenceInputSchema,
	ResolveTenantPolicyPresenceInputSchema,
	RequestMachineToolApprovalInputSchema,
	RequestNativeMachineToolApprovalInputSchema,
	PrepareOwnerPolicyReplayInputSchema,
	PrepareOwnerPolicyReplayResponseSchema,
	ResolveTenantPolicyCandidateResponseSchema,
	TenantToolPolicySchema,
	DeletedTenantPolicyFencesSchema,
} from "../schemas/tenant-tool-policy";
import {
	ResolveHomeToolApprovalInputSchema,
	ResolveHomeToolApprovalResponseSchema,
	RequestOwnerToolApprovalInputSchema,
	RequestOwnerToolApprovalResponseSchema,
	RecordPolicyToolApprovalInputSchema,
	RecordPolicyToolApprovalResponseSchema,
	ResolveOwnerSkillStartInputSchema,
	ResolveOwnerSkillStartResponseSchema,
	ResolveSkillManifestAuthorizationInputSchema,
	ResolveSkillManifestAuthorizationResponseSchema,
	ResolveAgentLifecycleAuthorizationInputSchema,
	ResolveAgentLifecycleAuthorizationResponseSchema,
	ResolveAgentTransportPolicyInputSchema,
	ResolveAgentTransportPolicyResponseSchema,
	ResolveToolGatewayInputSchema,
	ResolveToolGatewayResponseSchema,
	ResolveMcpToolApprovalGrantInputSchema,
	ResolveMcpToolApprovalGrantResponseSchema,
	ResolveWorkItemAuthorizationInputSchema,
	ResolveWorkItemAuthorizationResponseSchema,
	ResolveActionTypeOptInInputSchema,
	ResolveActionTypeOptInResponseSchema,
	ListActionTypeOptInsResponseSchema,
	SetActionTypeOptInInputSchema,
	SetActionTypeOptInResponseSchema,
	IssueSkillToolConsentInputSchema,
	ReviewedSkillToolSchema,
	SkillToolConsentSchema,
	RequestSkillToolApprovalInputSchema,
	RequestSkillToolApprovalResponseSchema,
	ResolveSkillToolConsentInputSchema,
	ResolveSkillToolConsentResponseSchema,
	OrganizationAutoApprovalSchema,
	SetOrganizationAutoApprovalInputSchema,
} from "../schemas/mcp-governance";
import {
	ConnectionSensitivitySchema,
	LatchRunSensitiveDataInputSchema,
	PersonalDataRedactionPolicySchema,
	ResolvePersonalDataRedactionInputSchema,
	ResolveSecretEgressPolicyInputSchema,
	ResolveConnectionSensitivityInputSchema,
	ResolveRunSensitiveDataLatchInputSchema,
	RunSensitiveDataLatchStateSchema,
	SecretEgressPolicySchema,
} from "../schemas/sensitive-data-latch";

export const mcpGovernanceContract = oc
	.route({ tags: ["mcp-governance"], prefix: "/mcpGovernance" })
	.errors(baseErrors)
	.router({
		resolveWorkspaceStandingAccess: oc
			.route({
				method: "POST",
				path: "/resolve-workspace-standing-access",
				summary: "Check a workspace connection grant at execution time",
				mcp: { hidden: true },
			})
			.input(WorkspaceStandingDispatchSchema)
			.output(z.strictObject({ grantId: z.string().nullable() })),
		resolveHomeToolApproval: oc
			.route({
				method: "POST",
				path: "/resolve-home-tool-approval",
				summary: "Verify an executing Home write's exact approval",
				mcp: { hidden: true },
			})
			.input(ResolveHomeToolApprovalInputSchema)
			.output(ResolveHomeToolApprovalResponseSchema),
		requestOwnerToolApproval: oc
			.route({
				method: "POST",
				path: "/request-owner-tool-approval",
				summary: "Park or consume an exact owner tool approval",
				mcp: { hidden: true },
			})
			.input(RequestOwnerToolApprovalInputSchema)
			.output(RequestOwnerToolApprovalResponseSchema),
		recordPolicyToolApproval: oc
			.route({
				method: "POST",
				path: "/record-policy-tool-approval",
				summary: "Record a gateway call and its automatic approval reason",
				mcp: { hidden: true },
			})
			.input(RecordPolicyToolApprovalInputSchema)
			.output(RecordPolicyToolApprovalResponseSchema),
		resolveOwnerSkillStart: oc
			.route({
				method: "POST",
				path: "/resolve-owner-skill-start",
				summary: "Verify an owner's start of an active skill",
				description:
					"Internal service-binding check used by the MCP gateway. Approves only when the caller is an active owner or admin of the gateway organization and the skill is active there with an executable workflow. Effects inside the run keep their own gates.",
				mcp: { hidden: true },
			})
			.input(ResolveOwnerSkillStartInputSchema)
			.output(ResolveOwnerSkillStartResponseSchema),
		resolveSkillManifestAuthorization: oc
			.route({
				method: "POST",
				path: "/resolve-skill-manifest-authorization",
				summary: "Verify a workflow's pinned skill capability",
				mcp: { hidden: true },
			})
			.input(ResolveSkillManifestAuthorizationInputSchema)
			.output(ResolveSkillManifestAuthorizationResponseSchema),
		resolveAgentLifecycleAuthorization: oc
			.route({
				method: "POST",
				path: "/resolve-agent-lifecycle-authorization",
				summary: "Verify a coding session's admitted lifecycle write",
				mcp: { hidden: true },
			})
			.input(ResolveAgentLifecycleAuthorizationInputSchema)
			.output(ResolveAgentLifecycleAuthorizationResponseSchema),
		resolveAgentTransportPolicy: oc
			.route({
				method: "POST",
				path: "/resolve-agent-transport-policy",
				summary: "Resolve autonomous third-party transport policy",
				description:
					"Internal service-binding lookup used by the MCP gateway. Resolves the calling tedi's policy-pack rollout switch for explicit destructive external/MCP tool policy; absence preserves the current behavior.",
				mcp: { hidden: true },
			})
			.input(ResolveAgentTransportPolicyInputSchema)
			.output(ResolveAgentTransportPolicyResponseSchema),
		resolveToolGateway: oc
			.route({
				method: "POST",
				path: "/resolve-tool-gateway",
				summary: "Resolve the organization's tool-gateway override",
				description:
					"Internal service-binding lookup used by the MCP gateway. Returns the organization-scoped `tool-gateway` policy pack head (or the pinned revision): its MCP Streamable HTTP endpoint, auth header and credential reference — never the secret, which `connections/resolveToolGatewaySecret` releases separately for the pinned revision. `gateway: null` means the organization inherits the platform default; `broken` means a published override cannot be honored and the call must stop.",
				mcp: { hidden: true },
			})
			.input(ResolveToolGatewayInputSchema)
			.output(ResolveToolGatewayResponseSchema),
		issueSkillToolConsent: oc
			.route({
				method: "POST",
				path: "/skill-tool-consents",
				summary: "Consent to a destructive tool on one active skill revision",
				tags: [signedInOnly("admin-or-owner")],
				mcp: {
					tool: "issue_skill_tool_consent",
					kind: "write",
					scope: "mcp:settings.write",
					endpointScope: true,
				},
			})
			.input(
				IssueSkillToolConsentInputSchema.extend({
					expectedMountDigest: z
						.string()
						.regex(/^[a-f0-9]{64}$/)
						.optional(),
					expectedAccountRevision: z
						.string()
						.regex(/^[a-f0-9]{64}$/)
						.optional(),
				}),
			)
			.output(SkillToolConsentSchema),
		listSkillToolConsents: oc
			.route({
				method: "GET",
				path: "/skill-tool-consents",
				summary: "List destructive tool consents for a skill",
				tags: [signedInOnly("admin-or-owner")],
				mcp: {
					tool: "list_skill_tool_consents",
					kind: "read",
					scope: "mcp:settings.read",
					endpointScope: true,
				},
			})
			.input(
				z
					.object({
						skillId: z.string().min(1).max(128),
						reviewForTedi: z.string().min(1).max(128).optional(),
						expectedSkillRevision: z.number().int().positive().optional(),
					})
					.strict(),
			)
			.output(
				z.object({
					data: z.array(SkillToolConsentSchema),
					tools: z.array(ReviewedSkillToolSchema).optional(),
				}),
			),
		revokeSkillToolConsent: oc
			.route({
				method: "DELETE",
				path: "/skill-tool-consents/{id}",
				summary: "Revoke a skill revision's destructive tool consent",
				tags: [signedInOnly("admin-or-owner")],
				mcp: {
					tool: "revoke_skill_tool_consent",
					kind: "write",
					scope: "mcp:settings.write",
					endpointScope: true,
				},
			})
			.input(z.object({ id: z.uuid() }))
			.output(SkillToolConsentSchema),
		resolveSkillToolConsent: oc
			.route({
				method: "POST",
				path: "/resolve-skill-tool-consent",
				summary: "Resolve a live skill run's exact destructive tool consent",
				mcp: { hidden: true },
			})
			.input(ResolveSkillToolConsentInputSchema)
			.output(ResolveSkillToolConsentResponseSchema),
		requestSkillToolApproval: oc
			.route({
				method: "POST",
				path: "/request-skill-tool-approval",
				summary: "Park or consume a skill run's exact destructive tool call",
				mcp: { hidden: true },
			})
			.input(RequestSkillToolApprovalInputSchema)
			.output(RequestSkillToolApprovalResponseSchema),
		resolveToolApprovalGrant: oc
			.route({
				method: "POST",
				path: "/resolve-tool-approval-grant",
				summary: "Resolve an MCP tool-approval grant",
				description:
					"Internal service-binding lookup used by the MCP gateway's destructive-tool approval gate. Finds an active grant for the subject/tool scope and, for a 'once' grant, atomically consumes it in the same call. Returns approved:false on any absence/expiry/race-loss — callers must treat that as 'fall through to normal elicitation', never as approval.",
				mcp: { hidden: true },
			})
			.input(ResolveMcpToolApprovalGrantInputSchema)
			.output(ResolveMcpToolApprovalGrantResponseSchema),
		resolveWorkItemAuthorization: oc
			.route({
				method: "POST",
				path: "/resolve-work-item-authorization",
				summary: "Resolve a Work Item authorization receipt",
				description:
					"Internal service-binding gate for bounded autonomous owned-channel publishing. Approves only when the calling tedi owns exactly one active leaf carrying a current, user-authored, structurally valid authorization receipt whose scope matches the tool arguments.",
				mcp: { hidden: true },
			})
			.input(ResolveWorkItemAuthorizationInputSchema)
			.output(ResolveWorkItemAuthorizationResponseSchema),
		resolveActionTypeOptIn: oc
			.route({
				method: "POST",
				path: "/resolve-action-type-opt-in",
				summary: "Resolve an organization's opt-in for a tool action type",
				description:
					"Internal service-binding lookup used by the MCP gateway. Approves only when an organization admin let this declared action type run without asking and the type is not platform-critical.",
				mcp: { hidden: true },
			})
			.input(ResolveActionTypeOptInInputSchema)
			.output(ResolveActionTypeOptInResponseSchema),
		listActionTypeOptIns: oc
			.route({
				method: "GET",
				path: "/action-type-opt-ins",
				summary: "List actions that run without asking",
				description:
					"Lists the declared tool action types an organization admin let run without an approval card, for example comment_on_issue.",
				mcp: { hidden: true },
			})
			.output(ListActionTypeOptInsResponseSchema),
		setActionTypeOptIn: oc
			.route({
				method: "POST",
				path: "/action-type-opt-ins",
				summary: "Let an action run without asking, or ask again",
				description:
					"Organization owners and admins only. Lets every tool that declares this action type run without an approval card, or turns that off. Platform-critical types such as payments, sending messages, publishing, deletion and access changes always ask and are refused. Tools with no declared action type keep asking.",
				mcp: { hidden: true },
			})
			.input(SetActionTypeOptInInputSchema)
			.output(SetActionTypeOptInResponseSchema),
		getOrganizationAutoApproval: oc
			.route({
				method: "GET",
				path: "/auto-approval",
				summary: "Show what runs without asking",
				description:
					"Lists the everyday groups of Tedix operations that run without an approval card, whether each is on for this organization, and the single tools the organization added or set to always ask.",
				mcp: { hidden: true },
			})
			.output(OrganizationAutoApprovalSchema),
		setOrganizationAutoApproval: oc
			.route({
				method: "POST",
				path: "/auto-approval",
				summary: "Change what runs without asking",
				description:
					"Organization owners and admins only. Turns a default group on or off, or sets one Tedix tool to run without asking, always ask, or follow the default. Critical actions such as payments, sending messages, publishing, deletion and access changes always ask and are refused.",
				mcp: { hidden: true },
			})
			.input(SetOrganizationAutoApprovalInputSchema)
			.output(OrganizationAutoApprovalSchema),
		listTenantToolPolicies: oc
			.route({
				method: "GET",
				path: "/tenant-tool-policies",
				summary: "List tool policy revisions",
				mcp: { hidden: true },
			})
			.output(z.object({ items: z.array(TenantToolPolicySchema) })),
		listDeletedTenantPolicyFences: oc
			.route({
				method: "GET",
				path: "/tenant-tool-policies/deleted",
				summary: "List deleted rule revisions requiring review",
				mcp: { hidden: true },
			})
			.output(DeletedTenantPolicyFencesSchema),
		prepareTenantToolPolicy: oc
			.route({
				method: "POST",
				path: "/tenant-tool-policies/prepare",
				summary: "Prepare a tool policy for owner review",
				mcp: { hidden: true },
			})
			.input(PrepareTenantToolPolicyInputSchema)
			.output(PrepareTenantToolPolicyResponseSchema),
		prepareHybridTenantToolPolicy: oc
			.route({
				method: "POST",
				path: "/tenant-tool-policies/prepare-profile",
				summary: "Prepare a profile-bound tool policy",
				mcp: { hidden: true },
			})
			.input(PrepareHybridTenantToolPolicyInputSchema)
			.output(PrepareHybridTenantToolPolicyResponseSchema),
		prepareMachineTenantToolPolicy: oc
			.route({
				method: "POST",
				path: "/tenant-tool-policies/prepare-machine",
				summary: "Prepare an owner-reviewed machine tool policy",
				mcp: { hidden: true },
			})
			.input(PrepareMachineTenantToolPolicyInputSchema)
			.output(PrepareMachineTenantToolPolicyResponseSchema),
		createTenantToolPolicy: oc
			.route({
				method: "POST",
				path: "/tenant-tool-policies",
				summary: "Create an owner-approved tool policy revision",
				mcp: { hidden: true },
			})
			.input(CreateTenantToolPolicyInputSchema)
			.output(z.object({ policy: TenantToolPolicySchema })),
		revokeTenantToolPolicy: oc
			.route({
				method: "POST",
				path: "/tenant-tool-policies/revoke",
				summary: "Revoke a tool policy revision",
				mcp: { hidden: true },
			})
			.input(z.object({ id: z.string().min(1) }))
			.output(z.object({ policy: TenantToolPolicySchema })),
		resolveTenantToolPolicy: oc
			.route({
				method: "POST",
				path: "/resolve-tenant-tool-policy",
				summary: "Resolve an owner-approved tool policy revision",
				mcp: { hidden: true },
			})
			.input(ResolveTenantToolPolicyInputSchema)
			.output(ResolveTenantToolPolicyResponseSchema),
		resolveTenantPolicyCandidate: oc
			.route({
				method: "POST",
				path: "/resolve-tenant-policy-candidate",
				summary:
					"Find a profile-bound policy candidate without authorizing execution",
				mcp: { hidden: true },
			})
			.input(ResolveTenantPolicyCandidateInputSchema)
			.output(ResolveTenantPolicyCandidateResponseSchema),
		resolveTenantPolicyDiscovery: oc
			.route({
				method: "POST",
				path: "/resolve-tenant-policy-discovery",
				summary: "Describe whether a reviewed policy could apply",
				mcp: { hidden: true },
			})
			.input(ResolveTenantPolicyDiscoveryInputSchema)
			.output(ResolveTenantPolicyDiscoveryResponseSchema),
		resolveMachinePolicyCandidate: oc
			.route({
				method: "POST",
				path: "/resolve-machine-policy-candidate",
				summary:
					"Find a machine policy candidate without authorizing execution",
				mcp: { hidden: true },
			})
			.input(ResolveMachinePolicyCandidateInputSchema)
			.output(ResolveMachinePolicyCandidateResponseSchema),
		resolveMachinePolicyAnyRoot: oc
			.route({
				method: "POST",
				path: "/resolve-machine-policy-any-root",
				summary: "Find one unambiguous machine policy by source",
				mcp: { hidden: true },
			})
			.input(ResolveMachinePolicyAnyRootInputSchema)
			.output(ResolveMachinePolicyCandidateResponseSchema),
		resolveNativeRpcPolicyCandidate: oc
			.route({
				method: "POST",
				path: "/resolve-native-rpc-policy-candidate",
				summary: "Find a native RPC policy candidate",
				mcp: { hidden: true },
			})
			.input(ResolveMachinePolicyCandidateInputSchema)
			.output(ResolveNativeRpcPolicyCandidateResponseSchema),
		resolveTenantPolicyOrganizationPresence: oc
			.route({
				method: "POST",
				path: "/resolve-tenant-policy-organization-presence",
				summary: "Check whether the organization has any policy fence",
				mcp: { hidden: true },
			})
			.input(ResolveTenantPolicyOrganizationPresenceInputSchema)
			.output(z.object({ fenced: z.boolean() })),
		resolveTenantPolicyPresence: oc
			.route({
				method: "POST",
				path: "/resolve-tenant-policy-presence",
				summary: "Check whether a policy fence may apply",
				mcp: { hidden: true },
			})
			.input(ResolveTenantPolicyPresenceInputSchema)
			.output(z.object({ fenced: z.boolean() })),
		resolveMachinePolicyDiscovery: oc
			.route({
				method: "POST",
				path: "/resolve-machine-policy-discovery",
				summary: "Describe whether a reviewed machine policy could apply",
				mcp: { hidden: true },
			})
			.input(ResolveMachinePolicyDiscoveryInputSchema)
			.output(ResolveTenantPolicyDiscoveryResponseSchema),
		prepareOwnerPolicyReplay: oc
			.route({
				method: "POST",
				path: "/prepare-owner-policy-replay",
				summary: "Prepare an exact approved owner replay",
				mcp: { hidden: true },
			})
			.input(PrepareOwnerPolicyReplayInputSchema)
			.output(PrepareOwnerPolicyReplayResponseSchema),
		requestMachineToolApproval: oc
			.route({
				method: "POST",
				path: "/request-machine-tool-approval",
				summary: "Park or consume an exact machine tool approval",
				mcp: { hidden: true },
			})
			.input(RequestMachineToolApprovalInputSchema)
			.output(RequestOwnerToolApprovalResponseSchema),
		requestNativeMachineToolApproval: oc
			.route({
				method: "POST",
				path: "/request-native-machine-tool-approval",
				summary: "Park or consume an exact native machine tool approval",
				mcp: { hidden: true },
			})
			.input(RequestNativeMachineToolApprovalInputSchema)
			.output(RequestOwnerToolApprovalResponseSchema),
		prepareNativeRpcPolicy: oc
			.route({
				method: "POST",
				path: "/tenant-tool-policies/prepare-native",
				summary: "Prepare a native RPC policy for owner review",
				mcp: { hidden: true },
			})
			.input(PrepareNativeRpcPolicyInputSchema)
			.output(PrepareNativeRpcPolicyResponseSchema),
		prepareProviderIdentityProfile: oc
			.route({
				method: "POST",
				path: "/provider-identity-profiles/prepare",
				summary: "Prepare a provider identity profile for owner review",
				mcp: { hidden: true },
			})
			.input(PrepareProviderIdentityProfileInputSchema)
			.output(PrepareProviderIdentityProfileResponseSchema),
		createProviderIdentityProfile: oc
			.route({
				method: "POST",
				path: "/provider-identity-profiles",
				summary: "Record an owner-reviewed provider identity profile",
				mcp: { hidden: true },
			})
			.input(CreateProviderIdentityProfileInputSchema)
			.output(z.object({ profile: ProviderIdentityProfileSchema })),
		listProviderIdentityProfiles: oc
			.route({
				method: "GET",
				path: "/provider-identity-profiles",
				summary: "List provider identity profiles",
				mcp: { hidden: true },
			})
			.output(z.object({ items: z.array(ProviderIdentityProfileSchema) })),
		revokeProviderIdentityProfile: oc
			.route({
				method: "POST",
				path: "/provider-identity-profiles/revoke",
				summary: "Revoke a provider identity profile",
				mcp: { hidden: true },
			})
			.input(z.object({ id: z.string().min(1) }))
			.output(z.object({ profile: ProviderIdentityProfileSchema })),
		resolveProviderIdentityProfile: oc
			.route({
				method: "POST",
				path: "/resolve-provider-identity-profile",
				summary: "Resolve an owner-reviewed provider identity profile",
				mcp: { hidden: true },
			})
			.input(
				z.object({ organizationId: z.string().min(1), id: z.string().min(1) }),
			)
			.output(z.object({ profile: ProviderIdentityProfileSchema.nullable() })),
		probeProviderIdentityProfile: oc
			.route({
				method: "POST",
				path: "/provider-identity-profiles/probe",
				summary: "Verify an owner-reviewed provider identity",
				mcp: { hidden: true },
			})
			.input(ProbeProviderIdentityProfileInputSchema)
			.output(ProbeProviderIdentityProfileResponseSchema),
		redeemProviderIdentityProbe: oc
			.route({
				method: "POST",
				path: "/provider-identity-profiles/redeem-probe",
				summary: "Redeem verified provider probe authority",
				mcp: { hidden: true },
			})
			.input(RedeemProviderIdentityProbeInputSchema)
			.output(RedeemProviderIdentityProbeResponseSchema),
		recordMachineProviderProbe: oc
			.route({
				method: "POST",
				path: "/provider-identity-profiles/record-machine-probe",
				summary: "Record verified machine probe",
				mcp: { hidden: true },
			})
			.input(RecordMachineProviderProbeInputSchema)
			.output(z.object({ receiptId: z.uuid() })),
		listMachinePolicyInventory: oc
			.route({
				method: "GET",
				path: "/tenant-tool-policies/machine-inventory",
				summary: "List active machine sessions for owner review",
				mcp: { hidden: true },
			})
			.output(MachinePolicyInventorySchema),
		listMachineProviderProbes: oc
			.route({
				method: "GET",
				path: "/provider-identity-profiles/machine-probes",
				summary: "List machine proofs for owner review",
				mcp: { hidden: true },
			})
			.output(MachineProviderProbeListSchema),
		prepareMachineIdentityProbe: oc
			.route({
				method: "POST",
				path: "/provider-identity-profiles/prepare-machine-probe",
				summary: "Prepare a machine identity proof",
				mcp: { scope: "connections.execute" },
			})
			.input(PrepareMachineIdentityProbeInputSchema)
			.output(z.object({ receiptId: z.uuid() })),
		redeemMachineIdentityProbe: oc
			.route({
				method: "POST",
				path: "/provider-identity-profiles/redeem-machine-probe",
				summary: "Redeem machine probe authority",
				mcp: { hidden: true },
			})
			.input(RedeemProviderIdentityProbeInputSchema)
			.output(RedeemMachineIdentityProbeResponseSchema),
		latchRunSensitiveData: oc
			.route({
				method: "POST",
				path: "/latch-run-sensitive-data",
				summary: "Record that a run read a sensitive source",
				description:
					"Internal service-binding call from the MCP gateway after a successful read. Latches the run row when the tool is declared sensitive or the connection's classification is restricted; otherwise leaves it unchanged. Returns the run's current latch state.",
				mcp: { hidden: true },
			})
			.input(LatchRunSensitiveDataInputSchema)
			.output(RunSensitiveDataLatchStateSchema),
		resolveRunSensitiveDataLatch: oc
			.route({
				method: "POST",
				path: "/resolve-run-sensitive-data-latch",
				summary: "Read a run's sensitive-data latch",
				description:
					"Internal service-binding read used before public egress and before grant or policy auto-approval. `known: false` means no run row matched.",
				mcp: { hidden: true },
			})
			.input(ResolveRunSensitiveDataLatchInputSchema)
			.output(RunSensitiveDataLatchStateSchema),
		resolveSecretEgressPolicy: oc
			.route({
				method: "POST",
				path: "/resolve-secret-egress-policy",
				summary: "Read the organization's secret-egress policy",
				description:
					"Internal service-binding read used before a tool call whose arguments can leave Tedix — an external or upstream-MCP transport, or an internal tool declared public egress. Absent or invalid settings resolve to block.",
				mcp: { hidden: true },
			})
			.input(ResolveSecretEgressPolicyInputSchema)
			.output(SecretEgressPolicySchema),
		resolveConnectionSensitivity: oc
			.route({
				method: "POST",
				path: "/resolve-connection-sensitivity",
				summary: "Read whether a connection is classified restricted",
				description:
					"Internal service-binding read the MCP gateway makes before a connected read inside a run to decide whether that read must latch the run. A read on a connection that is not restricted never reaches the latch write.",
				mcp: { hidden: true },
			})
			.input(ResolveConnectionSensitivityInputSchema)
			.output(ConnectionSensitivitySchema),
		resolvePersonalDataRedaction: oc
			.route({
				method: "POST",
				path: "/resolve-personal-data-redaction",
				summary: "Read the organization's personal-data redaction setting",
				description:
					"Internal service-binding read the MCP gateway makes before a tool declared sensitive_data returns its result. Absent or invalid settings resolve to disabled.",
				mcp: { hidden: true },
			})
			.input(ResolvePersonalDataRedactionInputSchema)
			.output(PersonalDataRedactionPolicySchema),
	});
