import { mcpGovernanceOs } from "./mcp-governance-context";
import { resolveWorkspaceStandingAccess } from "./mcp-governance-workspace-standing-access";
import {
	issueSkillToolConsent,
	listSkillToolConsents,
	resolveSkillToolConsent,
	revokeSkillToolConsent,
} from "./mcp-governance-skill-consents";
import { requestSkillToolApproval } from "./mcp-governance-skill-approvals";
import {
	latchRunSensitiveData,
	resolveAgentLifecycleAuthorization,
	resolveAgentTransportPolicy,
	resolveConnectionSensitivity,
	resolvePersonalDataRedaction,
	resolveRunSensitiveDataLatch,
	resolveSecretEgressPolicy,
	resolveSkillManifestAuthorization,
	resolveToolApprovalGrant,
	resolveToolGateway,
	resolveWorkItemAuthorization,
} from "./mcp-governance-gateway-policy";
import {
	prepareProviderIdentityProfile,
	createProviderIdentityProfile,
} from "./provider-identity-profile-create";
import {
	revokeProviderIdentityProfile,
	resolveProviderIdentityProfile,
	redeemProviderIdentityProbe,
} from "./provider-identity-profile-resolve";
import {
	listProviderIdentityProfiles,
	probeProviderIdentityProfile,
	listMachineProviderProbes,
} from "./provider-identity-profiles";
import {
	recordMachineProviderProbe,
	prepareMachineIdentityProbe,
	redeemMachineIdentityProbe,
} from "./machine-identity-probes";
import {
	listDeletedTenantPolicyFences,
	listTenantToolPolicies,
	listMachinePolicyInventory,
} from "./mcp-governance-tenant-policy";
import {
	prepareTenantToolPolicy,
	prepareHybridTenantToolPolicy,
	prepareNativeRpcPolicy,
	prepareMachineTenantToolPolicy,
} from "./tenant-policy-prepare";
import {
	resolveMachinePolicyAnyRoot,
	resolveMachinePolicyCandidate,
	resolveNativeRpcPolicyCandidate,
	resolveTenantPolicyCandidate,
	resolveTenantToolPolicy,
} from "./tenant-policy-candidates";
import {
	resolveMachinePolicyDiscovery,
	resolveTenantPolicyDiscovery,
} from "./tenant-policy-discovery";
import {
	resolveTenantPolicyOrganizationPresence,
	resolveTenantPolicyPresence,
} from "./tenant-policy-presence";
import {
	createTenantToolPolicy,
	revokeTenantToolPolicy,
} from "./tenant-policy-write";
import {
	resolveHomeToolApproval,
	recordPolicyToolApproval,
	prepareOwnerPolicyReplay,
	requestMachineToolApproval,
	requestNativeMachineToolApproval,
	requestOwnerToolApproval,
	resolveOwnerSkillStart,
} from "./mcp-governance-owner-approval";
import {
	resolveActionTypeOptIn,
	listActionTypeOptIns,
	getOrganizationAutoApproval,
	setOrganizationAutoApproval,
	setActionTypeOptIn,
} from "./mcp-governance-opt-ins";

export const mcpGovernanceContractRouter = mcpGovernanceOs.router({
	resolveWorkspaceStandingAccess,
	issueSkillToolConsent,
	listSkillToolConsents,
	resolveSkillToolConsent,
	requestSkillToolApproval,
	revokeSkillToolConsent,
	resolveHomeToolApproval,
	recordPolicyToolApproval,
	prepareOwnerPolicyReplay,
	requestMachineToolApproval,
	requestNativeMachineToolApproval,
	requestOwnerToolApproval,
	resolveOwnerSkillStart,
	resolveSkillManifestAuthorization,
	resolveAgentLifecycleAuthorization,
	resolveAgentTransportPolicy,
	resolveToolGateway,
	resolveToolApprovalGrant,
	resolveActionTypeOptIn,
	listActionTypeOptIns,
	getOrganizationAutoApproval,
	setOrganizationAutoApproval,
	setActionTypeOptIn,
	listDeletedTenantPolicyFences,
	listTenantToolPolicies,
	prepareTenantToolPolicy,
	prepareHybridTenantToolPolicy,
	prepareNativeRpcPolicy,
	prepareMachineTenantToolPolicy,
	createTenantToolPolicy,
	revokeTenantToolPolicy,
	resolveTenantToolPolicy,
	resolveTenantPolicyCandidate,
	resolveTenantPolicyOrganizationPresence,
	resolveTenantPolicyPresence,
	resolveMachinePolicyAnyRoot,
	resolveNativeRpcPolicyCandidate,
	resolveMachinePolicyCandidate,
	resolveMachinePolicyDiscovery,
	resolveTenantPolicyDiscovery,
	prepareProviderIdentityProfile,
	createProviderIdentityProfile,
	listProviderIdentityProfiles,
	revokeProviderIdentityProfile,
	resolveProviderIdentityProfile,
	probeProviderIdentityProfile,
	redeemProviderIdentityProbe,
	recordMachineProviderProbe,
	listMachinePolicyInventory,
	listMachineProviderProbes,
	prepareMachineIdentityProbe,
	redeemMachineIdentityProbe,
	resolveWorkItemAuthorization,
	latchRunSensitiveData,
	resolveRunSensitiveDataLatch,
	resolveSecretEgressPolicy,
	resolveConnectionSensitivity,
	resolvePersonalDataRedaction,
});
