export const agentBillingLedgerPath = "/api/rpc/orgUsage/getBillingLedger";
export const principalsPath =
	"/api/rpc/externalAgentIdentity/listPrincipalStatusPage";
// The Agent status controls' change. An agent's request runs as the fixture
// change, which the API allows only on a verification fixture other than the
// agent itself, and only between active and suspended.
export const principalStatusPath =
	"/api/rpc/externalAgentIdentity/setPrincipalStatus";
export const membersPath = "/api/rpc/members/listMembers";
export const memberPath = "/api/rpc/members/getMember";
export const capabilityScopesPath = "/api/rpc/members/listCapabilityScopes";
/** Reads and changes whose organization must be this host's organization. */
export const organizationBoundPaths = new Set([
	agentBillingLedgerPath,
	principalsPath,
	principalStatusPath,
	membersPath,
	memberPath,
	capabilityScopesPath,
]);

export const billingOverviewPath = "/api/rpc/billing/getOverview";
export const setVerificationBudgetPath =
	"/api/rpc/mcpPayments/setVerificationBudget";
export const disableVerificationBudgetPath =
	"/api/rpc/mcpPayments/disableVerificationBudget";
export const verificationBudgetWrites = new Set([
	setVerificationBudgetPath,
	disableVerificationBudgetPath,
]);
export const workDashboardReads = new Set([
	"/api/rpc/projects/get",
	"/api/rpc/workItems/listCases",
	"/api/rpc/workItems/list",
	"/api/rpc/workItems/listAttemptProjection",
]);
export const readPaths = new Set([
	...workDashboardReads,
	"/api/rpc/osWorkspaces/workspaces/list",
	"/api/rpc/osWorkspaces/workspaces/get",
	"/api/rpc/osWorkspaces/work/listProjects",
	"/api/rpc/projects/list",
	"/api/rpc/osWorkspaces/gadgets/workApps",
	"/api/rpc/dispatcherHealth/list",
	"/api/rpc/workItems/listResourcePools",
	"/api/rpc/billing/getAgentUsage",
	billingOverviewPath,
	"/api/rpc/billing/getDailyUsage",
	agentBillingLedgerPath,
	"/api/rpc/mcpPayments/listEvents",
	"/api/rpc/mcpPayments/spendSummary",
	"/api/rpc/mcpPayments/listPolicies",
	"/api/rpc/mcpPayments/getEffectivePolicy",
	"/api/rpc/mcpPayments/getReceipt",
	"/api/rpc/mcpPayments/listAccounts",
	"/api/rpc/mcpPayments/listReservations",
	principalsPath,
	membersPath,
	memberPath,
	capabilityScopesPath,
]);

export const appDetailPath = "/api/rpc/apps/getByIdWithTools";
export const appAdaptersPath = "/api/rpc/appAdapters/list";
export const appSecretsPath = "/api/rpc/appSecrets/list";
export const usagePath = "/api/rpc/adapterBindings/listAdaptersUsingSecret";
export const bindingsPath = "/api/rpc/adapterBindings/listByAdapter";
export const configVersionsPath = "/api/rpc/apps/listConfigVersions";
// The Config versions tab's changes. They run on the test app only, under the
// agent's own credential, so the organization's approval rules still apply.
export const configVersionWritePaths = new Set([
	"/api/rpc/apps/createConfigVersion",
	"/api/rpc/apps/publishConfigVersion",
	"/api/rpc/apps/activateConfigVersion",
]);
export const fixturePaths = new Set([
	appDetailPath,
	appAdaptersPath,
	appSecretsPath,
	usagePath,
	bindingsPath,
	configVersionsPath,
	...configVersionWritePaths,
]);
