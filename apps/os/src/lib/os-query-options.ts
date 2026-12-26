import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { createOsInspectionApi, osApi } from "@/lib/api";

/**
 * Canonical TanStack Query definitions for every contract-backed OS request.
 * Endpoint identity and the complete validated input are encoded in generated
 * keys. Local-only projections remain explicitly documented beside their
 * projection stores instead of masquerading as API requests.
 */
export const osQuery = createTanstackQueryUtils(osApi);

const inspectionQueries = new Map<
	string,
	ReturnType<typeof createTanstackQueryUtils<typeof osApi>>
>();

/**
 * Reads of a workspace an organization admin is inspecting. Their keys sit
 * under their own `inspection` prefix, so they never share a cache entry with
 * the same read made without an inspection.
 */
export function workspaceInspectionQuery(workspaceId: string) {
	let utils = inspectionQueries.get(workspaceId);
	if (!utils) {
		utils = createTanstackQueryUtils(createOsInspectionApi(workspaceId), {
			path: ["inspection", workspaceId],
		});
		inspectionQueries.set(workspaceId, utils);
	}
	return utils;
}

/**
 * The validated input a contract procedure accepts, mirrored from the client
 * so a factory forwards a call site's exact input without restating an enum
 * the contract already owns. A generated key encodes the complete input, so
 * this type is the cache identity — widening it silently splits or merges
 * cache entries.
 */
export type ClientInput<TProcedure extends (...args: never[]) => unknown> =
	NonNullable<Parameters<TProcedure>[0]>;

/** Partial generated keys for invalidating every input variant under a domain. */
export const osQueryKeys = {
	/** Every page of the key list; expiring-key reads live under their own key. */
	apiKeys: () => osQuery.organizations.listApiKeys.key({ type: "query" }),
	/**
	 * The whole apps domain: the list, the eligibility-free detail read, and
	 * `getByIdWithTools`. An `apps.update` (details form, sync interval, MCP
	 * config, logo bind) or `apps.delete` invalidates here so every app-record
	 * reader converges.
	 */
	apps: () => osQuery.apps.key(),
	/** The Work app list and each sidebar page's app. */
	workApps: () => osQuery.osWorkspaces.gadgets.workApps.key({ type: "query" }),
	appAdapters: () => osQuery.appAdapters.key(),
	appContentSources: () => osQuery.content.listSources.key({ type: "query" }),
	appSecrets: () => osQuery.appSecrets.key({ type: "query" }),
	appTediAssignments: () => osQuery.tediAppAssignments.key({ type: "query" }),
	appTools: () => osQuery.appTools.key({ type: "query" }),
	approvalRules: () => osQuery.osApprovalRules.key({ type: "query" }),
	/** The canonical read changed by subscription and capacity checkouts. */
	billingOverview: () => osQuery.billing.getOverview.key({ type: "query" }),
	/** Limit resets of the open organization and of any a platform admin chose. */
	billingUsageResets: () =>
		osQuery.billing.listUsageResets.key({ type: "query" }),
	expiringApiKeys: () =>
		osQuery.organizations.getExpiringKeys.key({ type: "query" }),
	approvals: () => osQuery.tediApprovals.key({ type: "query" }),
	blueprints: () => osQuery.osWorkspaces.blueprints.key({ type: "query" }),
	/**
	 * The whole connections domain — the caller's connections AND the provider
	 * catalog, whose `referencedByOrg`/connected state a connect, disconnect, or
	 * stored key can change. Invalidated by the OAuth popup listener,
	 * disconnect mutation, and API key dialog.
	 */
	connections: () => osQuery.connections.key({ type: "query" }),
	/** A tedi's delegation profile and its permission list; an owner toggle changes both. */
	earnedDelegation: () => osQuery.earnedDelegation.key({ type: "query" }),
	/** The Goals list and each goal read; projects show their goal's title. */
	goals: () => osQuery.tediObjectives.key(),
	/** Per-resource audit trails, such as a tedi's recent changes. */
	auditByResource: () => osQuery.audit.getByResource.key({ type: "query" }),
	/** Policy pack revisions and diffs; a restore publishes a new revision. */
	controlPlane: () => osQuery.controlPlane.key({ type: "query" }),
	/** Catalog list/detail/summary projections; installs can change installability. */
	catalog: () => osQuery.catalog.key({ type: "query" }),
	/**
	 * The org's own detail read plus every list projection that renders its
	 * name/slug/logo. Invalidating only `organizations.listMine` after a
	 * profile edit would leave the detail read — on the very page that edited
	 * it — stale; a profile mutation must invalidate all four.
	 */
	organizationDetail: () => osQuery.organizations.get.key({ type: "query" }),
	organizationFeatures: () =>
		osQuery.organizations.getFeatures.key({ type: "query" }),
	organizationInboundClients: () =>
		osQuery.organizations.listInboundClientInventory.key({ type: "query" }),
	organizationSignIns: () =>
		osQuery.organizations.listOrganizationMcpSignIns.key({ type: "query" }),
	organizationSsoStatus: () =>
		osQuery.organizations.getSsoStatus.key({ type: "query" }),
	organizationsOsMine: () =>
		osQuery.organizations.listOsMine.key({ type: "query" }),
	organizationsAllMine: () =>
		osQuery.organizations.listAllMine.key({ type: "query" }),
	personalAgentEnrollments: () =>
		osQuery.personalAgentInbound.list.key({ type: "query" }),
	/** Every project read: detail, list, rollup and the Projects view. */
	projects: () => osQuery.projects.key(),
	/** Every policy list read on /admin/payments, whatever its filters. */
	mcpPaymentsPolicies: () =>
		osQuery.mcpPayments.listPolicies.key({ type: "query" }),
	/** Active charter, revision history, and deterministic Owner brief. */
	organizationPurpose: () => osQuery.organizationPurpose.key({ type: "query" }),
	/** Org name/slug also render from the credential-resolved context. */
	operationalContext: () =>
		osQuery.userSettings.getContext.key({ type: "query" }),
	/** Every collaboration proposal list, whatever its filters. */
	collaborationProposals: () =>
		osQuery.osWorkspaces.collaboration.list.key({ type: "query" }),
	gadgets: () => osQuery.osWorkspaces.gadgets.key({ type: "query" }),
	homeMessages: () => osQuery.kernelRuntime.readMessages.key({ type: "query" }),
	homeRunSet: () => osQuery.kernelRuntime.readRunSet.key({ type: "query" }),
	members: () => osQuery.members.listMembers.key(),
	member: () => osQuery.members.getMember.key({ type: "query" }),
	modelCatalog: () => osQuery.modelCatalog.key({ type: "query" }),
	outputs: () => osQuery.osWorkspaces.outputs.key({ type: "query" }),
	/** Connected sources: an uploaded file leaves them when its Output is archived. */
	resources: () => osQuery.osWorkspaces.resources.key({ type: "query" }),
	/** Roster, detail, status, channel pairing, and operations projections. */
	tedis: () => osQuery.tedis.key({ type: "query" }),
	tediSecrets: () => osQuery.tediSecrets.key({ type: "query" }),
	/** Addresses, inbox pages, and thread reads for a tedi mailbox. */
	tediEmail: () => osQuery.tediEmail.key({ type: "query" }),
	tediAppAssignments: () => osQuery.tediAppAssignments.key({ type: "query" }),
	skillRunRetryCandidates: () =>
		osQuery.skills.listWorkflowRetryCandidates.key({ type: "query" }),
	skillRuns: () => osQuery.skills.runWorkflowHistory.key({ type: "query" }),
	runSensitiveDataLatch: () =>
		osQuery.skills.getRunSensitiveDataLatch.key({ type: "query" }),
	skills: () => osQuery.skills.key({ type: "query" }),
	skillSchedules: () =>
		osQuery.skills.listWorkflowSchedules.key({ type: "query" }),
	workflowDefinitionHealth: () =>
		osQuery.workflows.listDefinitionHealth.key({ type: "query" }),
	workspacePreferences: () =>
		osQuery.osWorkspaces.workspacePreferences.key({ type: "query" }),
	workApprovals: () => osQuery.workApprovals.listInbox.key({ type: "query" }),
	workBudgetEnvelopes: () =>
		osQuery.workItems.listBudgetEnvelopes.key({ type: "query" }),
	workCases: () => osQuery.workItems.listCases.key({ type: "query" }),
	/** Both graph-health reads; the steward run changes what each reports. */
	workGraphHealth: () =>
		osQuery.workItems.getWorkGraphHealth.key({ type: "query" }),
	orgGraphHealth: () =>
		osQuery.workItems.getOrgGraphHealth.key({ type: "query" }),
	workInteractions: () =>
		osQuery.workInteractions.listInbox.key({ type: "query" }),
	agentSessionRequests: () =>
		osQuery.workAgentSessions.listRequests.key({ type: "query" }),
	workResourcePools: () =>
		osQuery.workItems.listResourcePools.key({ type: "query" }),
	workspaces: () => osQuery.osWorkspaces.workspaces.key({ type: "query" }),
	/** Collaborators, share links and the caller's shared-workspace list. */
	collaborators: () => osQuery.osCollaborators.key({ type: "query" }),
} as const;
