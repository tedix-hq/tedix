/**
 * MCP Governance Router
 *
 * Internal, service-binding-only surface for the MCP tool-approval grant
 * layer. See `packages/api-contract/src/contracts/mcp-governance.ts` for the
 * "why not a direct D1 query from apps/mcp" rationale.
 */
import { getOrganizationApprovalPolicy } from "@tedix/db/queries/os-approval-rules";
import {
	getOrganizationById,
	getOrganizationByDescopeId,
} from "@tedix/db/queries/organizations/records";
import {
	getOrganizationPersonalDataRedaction,
	getOrganizationSecretEgressMode,
} from "@tedix/db/queries/organizations/policy";
import {
	getRunSensitiveDataLatch,
	isConnectionProviderRestricted,
	latchRunSensitiveData,
} from "@tedix/db/queries/sensitive-data-latch";
import { createError, ErrorCodes } from "../orpc";
import { resolveAgentLifecycleAuthorization } from "@tedix/db/queries/mcp-agent-lifecycle";
import { parseKernelGovernancePolicy } from "@tedix/api-contract/utils/kernel-write-approval";
import {
	isMethodAllowed,
	readPinnedCapabilityManifest,
} from "@tedix/api-contract/utils/skill-manifest";
import { getSkillRun } from "@tedix/db/queries/skill-runs/reports";
import { getSkillEntry } from "@tedix/db/queries/cognitive/skill-lookups";
import { skillMcpProxyIncludesSource } from "@tedix/db/queries/cognitive/skill-mcp-proxy-sources";
import { resolveSkillMcpNamespaceSlugs } from "@tedix/db/queries/cognitive/skill-mcp-runtime-bindings";
import { getPolicyPackById } from "@tedix/db/queries/control-plane/definitions";
import { resolveCapability } from "@tedix/db/queries/control-plane/capability";
import {
	TOOL_GATEWAY_CAPABILITY,
	TOOL_GATEWAY_DEFINITION_KEY,
	parseToolGatewayPolicy,
} from "@tedix/api-contract/schemas/tool-gateway";
import { getActivePolicyPackDefinition } from "@tedix/db/queries/kernel-runtime-support";
import { listOrganizationAutoApproval } from "@tedix/db/queries/mcp-auto-approval";
import { resolveToolApprovalGrant } from "@tedix/db/queries/mcp-grants";
import { resolveWorkItemAuthorization } from "@tedix/db/queries/mcp-governance";
import { getTediByIdForOrganization } from "@tedix/db/queries/tedi-reads";
import { readDelegationAutonomyLessons } from "@tedix/db/queries/work-items/delegation-autonomy";
import {
	serviceOs,
	assertGatewayOrganization,
	mcpGovernanceOs,
} from "./mcp-governance-context";
import {
	prepareProviderIdentityProfile,
	createProviderIdentityProfile,
	revokeProviderIdentityProfile,
	resolveProviderIdentityProfile,
	redeemProviderIdentityProbe,
} from "./mcp-governance-profile-mount";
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

const RESERVED_SKILL_NAMESPACES = new Set(["tedi", "home", "kernel", "os"]);

export const mcpGovernanceContractRouter = mcpGovernanceOs.router({
	resolveHomeToolApproval,
	recordPolicyToolApproval,
	prepareOwnerPolicyReplay,
	requestMachineToolApproval,
	requestNativeMachineToolApproval,
	requestOwnerToolApproval,
	resolveOwnerSkillStart,
	resolveSkillManifestAuthorization:
		serviceOs.resolveSkillManifestAuthorization.handler(
			async ({ input, context }) => {
				const environment =
					context.env.ENVIRONMENT === "development"
						? "development"
						: "production";
				const run = await getSkillRun(
					context.db,
					input.runId,
					input.organizationId,
					environment,
				);
				if (
					!run ||
					run.skillId !== input.skillId ||
					run.tediId !== input.tediId ||
					run.executionEpoch !== input.executionEpoch ||
					run.workflowRetiredAt ||
					!["queued", "running"].includes(run.status) ||
					!run.skillRevision
				)
					return { approved: false };
				const skill = await getSkillEntry(
					context.db,
					input.skillId,
					input.organizationId,
				);
				if (
					!skill ||
					(!["active", "proven", "crystallized"].includes(
						skill.lifecycleState ?? "",
					) &&
						!(
							skill.lifecycleState === "draft" &&
							run.certification === true &&
							run.createdBy?.startsWith("user:") &&
							skill.revision === run.skillRevision
						))
				)
					return {
						approved: false,
						...(skill?.lifecycleState === "draft"
							? { denialReason: "skill_draft" as const }
							: {}),
					};
				const manifest = readPinnedCapabilityManifest(run.capabilityManifest);
				if (!manifest) return { approved: false };
				const namespaces = Object.keys(manifest.mcp ?? {});
				const { namespaceToSlug } = await resolveSkillMcpNamespaceSlugs(
					context.db,
					{
						organizationId: input.organizationId,
						skillId: input.skillId,
						namespaces,
					},
				);
				const declaredNamespaces = namespaces.filter((namespace) =>
					isMethodAllowed(manifest, namespace, input.method),
				);
				// The target and namespace come from the gateway's resolved tool,
				// never call arguments.
				let declared: boolean;
				if (input.targetTediId) {
					// `tedi` is the run's own tedi. A named tedi namespace
					// (`ceo: [run_tedi_turn]`) declares that tedi of the same org.
					declared =
						(input.targetTediId === run.tediId &&
							declaredNamespaces.includes("tedi")) ||
						(declaredNamespaces.some(
							(namespace) =>
								namespace === input.namespace &&
								!RESERVED_SKILL_NAMESPACES.has(namespace) &&
								!namespaceToSlug[namespace],
						) &&
							Boolean(
								await getTediByIdForOrganization(
									context.db,
									input.targetTediId,
									input.organizationId,
								).then((tedi) => tedi && !tedi.retiredAt),
							));
				} else {
					declared = false;
					for (const namespace of declaredNamespaces) {
						if (namespace === "tedi") continue;
						const appSlug = namespaceToSlug[namespace];
						if (appSlug) {
							if (
								appSlug === input.sourceAppSlug ||
								(input.sourceAppSlug &&
									namespace !== "os" &&
									(await skillMcpProxyIncludesSource(context.db, {
										organizationId: input.organizationId,
										appSlug,
										sourceAppSlug: input.sourceAppSlug,
									})))
							)
								declared = true;
						} else if (namespace !== "os" && namespace === input.namespace)
							declared = true;
						if (declared) break;
					}
				}
				return declared
					? { approved: true, skillId: skill.id, revision: run.skillRevision }
					: { approved: false };
			},
		),
	resolveAgentLifecycleAuthorization:
		serviceOs.resolveAgentLifecycleAuthorization.handler(
			async ({ input, context }) => ({
				approved: await resolveAgentLifecycleAuthorization(context.db, input),
			}),
		),
	resolveAgentTransportPolicy: serviceOs.resolveAgentTransportPolicy.handler(
		async ({ input, context }) => {
			// Independent reads run together: one at a time they once took 4.5 s.
			const organizationPolicyRead = getActivePolicyPackDefinition(
				context.db,
				input.organizationId,
			);
			// Lessons only refine configured autonomy; skipping the work_events
			// scan otherwise saves up to 2 s per call.
			const lessons = organizationPolicyRead.then(
				(policy) =>
					parseKernelGovernancePolicy(policy?.governancePolicy).autonomy
						? readDelegationAutonomyLessons(
								context.db,
								input.organizationId,
							).then(
								(classes) => ({ classes }),
								(error: unknown) => ({ error }),
							)
						: { classes: [] },
				() => ({ classes: [] }),
			);
			const [approvalPolicy, tedi, organizationPolicy, autoApproval] =
				await Promise.all([
					getOrganizationApprovalPolicy(context.db, input.organizationId),
					input.tediId
						? getTediByIdForOrganization(
								context.db,
								input.tediId,
								input.organizationId,
							)
						: null,
					organizationPolicyRead,
					// The organization's own changes to the default; unreadable
					// settings fall back to the platform list.
					listOrganizationAutoApproval(context.db, {
						organizationId: input.organizationId,
					}).catch(() => null),
				]);
			if (input.tediId && !tedi)
				return {
					requireExplicitApprovalPolicy: false,
					platformAutonomy: false as const,
				};
			const organizationGovernance = parseKernelGovernancePolicy(
				organizationPolicy?.governancePolicy,
			);
			const autonomy = organizationGovernance.autonomy;
			const optOut = {
				approvalPolicy,
				...(organizationGovernance.platformAutonomy === false
					? { platformAutonomy: false as const }
					: {}),
				...(autoApproval &&
				(autoApproval.disabledGroups.length > 0 ||
					autoApproval.addedTools.length > 0 ||
					autoApproval.removedTools.length > 0)
					? { autoApproval }
					: {}),
			};
			if (autonomy) {
				const read = await lessons;
				if ("error" in read) throw read.error;
				autonomy.askForClasses = [
					...(autonomy.askForClasses ?? []),
					...read.classes,
				];
			}
			if (!tedi?.policyPackId) {
				return {
					requireExplicitApprovalPolicy: false,
					...(autonomy ? { autonomy } : {}),
					...optOut,
				};
			}
			const policyPack = await getPolicyPackById(context.db, tedi.policyPackId);
			if (
				!policyPack ||
				policyPack.status !== "active" ||
				(policyPack.organizationId !== null &&
					policyPack.organizationId !== input.organizationId)
			) {
				return {
					requireExplicitApprovalPolicy: false,
					...(autonomy ? { autonomy } : {}),
					...optOut,
				};
			}
			const governance = parseKernelGovernancePolicy(
				policyPack.definition?.governancePolicy,
			);
			return {
				...(autonomy ? { autonomy } : {}),
				...optOut,
				requireExplicitApprovalPolicy:
					governance.requireExplicitThirdPartyApprovalPolicy === true,
			};
		},
	),
	resolveToolGateway: serviceOs.resolveToolGateway.handler(
		async ({ input, context }) => {
			// The edge may address the organization by its canonical id or its
			// Descope tenant shape; the lookup and the gateway fence both run
			// on the canonical row.
			const organization =
				(await getOrganizationById(context.db, input.organizationId)) ??
				(await getOrganizationByDescopeId(context.db, input.organizationId));
			if (!organization)
				throw createError(ErrorCodes.NOT_FOUND, "Unknown organization");
			await assertGatewayOrganization(context, organization.id);
			const resolved = await resolveCapability(
				context.db,
				organization.id,
				TOOL_GATEWAY_CAPABILITY,
				input.pinnedRevisionId,
			);
			// A platform head answers the published default — the organization
			// has no own gateway, so calls keep their direct upstream transport.
			if (!resolved || resolved.owner !== "organization")
				return { gateway: null };
			const policy = parseToolGatewayPolicy(
				resolved.definition?.[TOOL_GATEWAY_DEFINITION_KEY],
			);
			// A broken override stops the call; the gateway is never bypassed
			// back to the platform default.
			if (!policy)
				return {
					gateway: null,
					broken: {
						revisionId: resolved.revisionId,
						reason: "tool gateway policy does not parse",
					},
				};
			return {
				gateway: {
					endpoint: policy.endpoint,
					authHeader: policy.auth.header,
					credentialRef: policy.auth.credentialRef,
					revisionId: resolved.revisionId,
					version: resolved.version,
				},
			};
		},
	),
	resolveToolApprovalGrant: serviceOs.resolveToolApprovalGrant.handler(
		async ({ input, context }) => {
			await assertGatewayOrganization(context, input.organizationId);
			const result = await resolveToolApprovalGrant(context.db, {
				organizationId: input.organizationId,
				subjectId: input.subjectId,
				appSlug: input.appSlug,
				toolId: input.toolId,
				grantKind: input.grantKind,
			});
			return result;
		},
	),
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
	resolveWorkItemAuthorization: serviceOs.resolveWorkItemAuthorization.handler(
		async ({ input, context }) => {
			if (input.websiteCall)
				await assertGatewayOrganization(context, input.organizationId);
			return resolveWorkItemAuthorization(context.db, {
				...input,
				authorizationSigningSecret: context.env.SECRETS_MASTER_KEY,
			});
		},
	),
	latchRunSensitiveData: serviceOs.latchRunSensitiveData.handler(
		async ({ input, context }) => {
			await assertGatewayOrganization(context, input.organizationId);
			const db = context.db;
			const reason = input.source.toolDeclaredSensitive
				? "tool_declared_sensitive"
				: input.source.untrustedSource === true
					? "untrusted_source"
					: input.source.connectionProviderId &&
						  (await isConnectionProviderRestricted(db, {
								organizationId: input.organizationId,
								providerId: input.source.connectionProviderId,
						  }))
						? "connection_restricted"
						: null;
			if (!reason)
				return getRunSensitiveDataLatch(db, {
					organizationId: input.organizationId,
					runRef: input.runRef,
				});
			return latchRunSensitiveData(db, {
				organizationId: input.organizationId,
				runRef: input.runRef,
				latch: {
					version: 1,
					latchedAt: new Date().toISOString(),
					source: {
						appSlug: input.source.appSlug,
						toolId: input.source.toolId,
						connectionProviderId: input.source.connectionProviderId,
						reason,
					},
				},
			});
		},
	),
	resolveRunSensitiveDataLatch: serviceOs.resolveRunSensitiveDataLatch.handler(
		async ({ input, context }) => {
			await assertGatewayOrganization(context, input.organizationId);
			const state = await getRunSensitiveDataLatch(context.db, {
				organizationId: input.organizationId,
				runRef: input.runRef,
			});
			const organization = state.latch
				? await getOrganizationById(context.db, input.organizationId)
				: undefined;
			return {
				...state,
				exactFetchApprovalEnabled:
					organization?.metadata?.sensitiveDataEgressApproval === true,
			};
		},
	),
	resolveSecretEgressPolicy: serviceOs.resolveSecretEgressPolicy.handler(
		async ({ input, context }) => {
			await assertGatewayOrganization(context, input.organizationId);
			return {
				mode: await getOrganizationSecretEgressMode(
					context.db,
					input.organizationId,
				),
			};
		},
	),
	resolveConnectionSensitivity: serviceOs.resolveConnectionSensitivity.handler(
		async ({ input, context }) => {
			await assertGatewayOrganization(context, input.organizationId);
			return {
				restricted: await isConnectionProviderRestricted(context.db, {
					organizationId: input.organizationId,
					providerId: input.connectionProviderId,
				}),
			};
		},
	),
	resolvePersonalDataRedaction: serviceOs.resolvePersonalDataRedaction.handler(
		async ({ input, context }) => {
			await assertGatewayOrganization(context, input.organizationId);
			return {
				enabled: await getOrganizationPersonalDataRedaction(
					context.db,
					input.organizationId,
				),
			};
		},
	),
});
