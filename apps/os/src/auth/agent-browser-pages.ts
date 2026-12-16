import { AppConfigVersionSchema } from "@tedix/api-contract/schemas/app";
import { BillingDailyUsageSchema } from "@tedix/api-contract/schemas/billing";
import {
	JsonValueSchema,
	PaginationMetaSchema,
} from "@tedix/api-contract/schemas/common";
import type { OsSidebarPage } from "@tedix/api-contract/schemas/os-gadgets";
import * as z from "zod";
import { agentTeamMemberSchema } from "../shared/agent-team-member";
import { McpProxyError } from "../widgets/proxy";
import {
	agentBrowserFailure as failure,
	type agentBrowserClaims,
	matchesAgentBrowserGateway,
	readAgentBrowserGateway,
	readAgentBrowserRpcInput,
	type AgentBrowserGateway,
} from "./agent-browser-gateway";

/** Sidebar pages an agent can open, with the filters each keeps in its address. */
const documents = new Map<string, { page: OsSidebarPage; search: string[] }>([
	["/computers", { page: "computers", search: [] }],
	["/computers/limits", { page: "computers", search: ["full", "resourceKey"] }],
	["/usage", { page: "usage", search: [] }],
]);

/** The sidebar page an agent may open at this address, or null. */
export function agentSidebarDocument(url: URL): OsSidebarPage | null {
	const document = documents.get(url.pathname);
	if (!document) return null;
	for (const key of url.searchParams.keys())
		if (!document.search.includes(key)) return null;
	return document.page;
}

/** The filters and open receipt Payments keeps in its address. */
const paymentsSearch = new Set([
	"hours",
	"status",
	"app",
	"tool",
	"tedi",
	"receipt",
]);

/** Whether an agent may open Payments at this address. */
export function agentPaymentsDocument(url: URL): boolean {
	if (url.pathname !== "/admin/payments") return false;
	for (const key of url.searchParams.keys())
		if (!paymentsSearch.has(key) || url.searchParams.getAll(key).length !== 1)
			return false;
	return true;
}

/**
 * Settings > Connected agents. An agent sees only the organization's
 * verification fixtures there, never its real agents.
 */
export function agentConnectedAgentsDocument(url: URL): boolean {
	return url.pathname === "/account/settings/connected-agents" && !url.search;
}

/** The Members tab's page and filters, each named once. */
const teamSearch: Record<string, (value: string) => boolean> = {
	tab: (value) => value === "members",
	page: (value) => /^[1-9][0-9]{0,3}$/.test(value),
	role: (value) => /^[a-z_]{1,32}$/.test(value),
	status: (value) => /^[a-z_]{1,32}$/.test(value),
};

/**
 * Team, read-only: an agent sees only the Members tab, and each member's
 * View access dialog with the scopes their permissions grant.
 */
export function agentTeamDocument(url: URL): boolean {
	if (url.pathname !== "/team") return false;
	for (const [key, value] of url.searchParams)
		if (!teamSearch[key]?.(value) || url.searchParams.getAll(key).length !== 1)
			return false;
	return true;
}

export function agentBillingDocument(url: URL): boolean {
	return (
		url.pathname === "/admin/billing" &&
		(!url.search || url.search === "?tab=overview")
	);
}

const uuid = z.uuid();
const appFixture = z.strictObject({
	organizationId: uuid,
	appId: uuid,
	adapterIds: z.array(z.string().min(1)).min(1).max(50),
	secretIds: z.array(uuid).min(1).max(50),
});
export type AgentAppFixture = z.infer<typeof appFixture>;

export function parseAgentAppFixture(value: string | undefined) {
	try {
		return value ? appFixture.parse(JSON.parse(value)) : null;
	} catch {
		return null;
	}
}

export function agentAppDocument(url: URL, fixture: AgentAppFixture | null) {
	return fixture &&
		!url.search &&
		(url.pathname === `/apps/${fixture.appId}/settings` ||
			url.pathname === `/apps/${fixture.appId}/tools`)
		? { appId: fixture.appId }
		: null;
}

const workspaceDocument = /^\/workspace\/([^/]+)$/;
const workspaceSearch: Record<string, (value: string) => boolean> = {
	pane: (value) => value === "work",
	workView: (value) => ["list", "board", "timeline"].includes(value),
	workProject: (value) => uuid.safeParse(value).success,
};

/**
 * The Workspace whose Work panel an agent may open at this address, or null.
 * Only the Work panel opens: its view and one linked project may be named.
 */
export function agentWorkspaceDocument(url: URL): string | null {
	const id = workspaceDocument.exec(url.pathname)?.[1];
	if (!id || !uuid.safeParse(id).success) return null;
	if (url.searchParams.get("pane") !== "work") return null;
	for (const [key, value] of url.searchParams) {
		const allowed = workspaceSearch[key];
		if (!allowed?.(value) || url.searchParams.getAll(key).length !== 1)
			return null;
	}
	return id.toLowerCase();
}

/** A page an agent may open through the read-only gateway. */
export type AgentPageDocument =
	| { sidebar: OsSidebarPage }
	| { workspaceId: string }
	| { billing: true }
	| { payments: true }
	| { connectedAgents: true }
	| { team: true }
	| { appId: string };

export const agentBillingLedgerPath = "/api/rpc/orgUsage/getBillingLedger";
const principalsPath = "/api/rpc/externalAgentIdentity/listPrincipalStatusPage";
// The Agent status controls' change. An agent's request runs as the fixture
// change, which the API allows only on a verification fixture other than the
// agent itself, and only between active and suspended.
const principalStatusPath = "/api/rpc/externalAgentIdentity/setPrincipalStatus";
const membersPath = "/api/rpc/members/listMembers";
const memberPath = "/api/rpc/members/getMember";
const capabilityScopesPath = "/api/rpc/members/listCapabilityScopes";
/** Reads and changes whose organization must be this host's organization. */
const organizationBoundPaths = new Set([
	agentBillingLedgerPath,
	principalsPath,
	principalStatusPath,
	membersPath,
	memberPath,
	capabilityScopesPath,
]);
const billingLedgerInput = z.strictObject({
	organizationId: z.string(),
	period: z.enum(["24h", "7d", "30d"]),
	limit: z.number().int().min(1).max(50),
});

// These run inside the gateway sandbox. A gateway result arrives in pages of
// about 12,000 characters, each a separate call against the agent's
// per-minute budget, so a read drops fields its page never shows and is sent
// gzip-compressed. The OS unpacks it and checks it against the contract.
const keepReadProviders = `(result) => ({ ...result, data: result.data.map((row) => row.duty?.providers ? { ...row, duty: { ...row.duty, providers: row.duty.providers.map(({ id, name, connected, planUsage }) => ({ id, name, connected, planUsage })) } } : row) })`;
const packResult = `async (value) => { const text = JSON.stringify(value); const bytes = new Uint8Array(await new Response(new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer()); let binary = ""; for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000)); return { gzipBase64: btoa(binary) }; }`;
// The Work panel never shows a Work Item's or project's description or
// project metadata, and they are most of each page.
const dropWorkItemDescriptions = `(result) => ({ ...result, data: result.data.map((item) => ({ ...item, description: null })) })`;
const dropProjectText = `(project) => ({ ...project, description: null, metadata: null })`;
const dropProjectListText = `(result) => ({ ...result, data: result.data.map(${dropProjectText}) })`;
// Project before packing the gateway response, then validate the same fields
// at the browser boundary.
const memberFields = JSON.stringify(Object.keys(agentTeamMemberSchema.shape));
const keepMemberView = `(member) => Object.fromEntries(${memberFields}.map((key) => [key, member[key]]))`;
const keepMemberListView = `({ data, pagination }) => ({ data: data.map(${keepMemberView}), pagination })`;
const memberListView = z.object({
	data: z.array(agentTeamMemberSchema),
	pagination: PaginationMetaSchema,
});
const memberView = z.object({ data: agentTeamMemberSchema });
const keepReadAttemptMetadata = `(result) => { const pick = (value, keys) => value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]])) : undefined; return { ...result, data: result.data.map((row) => { const source = row.attempt.metadata; const metadata = pick(source, ["agentHarness", "host", "agentSession", "machineName", "runnerSubscription"]) ?? {}; const runnerMetrics = pick(source?.runnerMetrics, ["subscription"]); const routing = pick(source?.routing, ["executor", "modelProvider", "providerKey"]); if (runnerMetrics) metadata.runnerMetrics = runnerMetrics; if (routing) metadata.routing = routing; return { ...row, attempt: { ...row.attempt, metadata } }; }) }; }`;

type Validate = (
	value: unknown,
) => ReturnType<z.ZodType["~standard"]["validate"]>;
type Read = {
	tool: string;
	/** Absent for a procedure without input; its request body is ignored. */
	input?: (raw: unknown) => Promise<object>;
	output: Validate;
	/** A projection the gateway runs before packing, chosen per input. */
	keep?: string | ((input: Record<string, unknown>) => string | undefined);
};

async function contractInput(schema: { validate: Validate }, raw: unknown) {
	const validated = await schema.validate(raw);
	if (validated.issues) throw new Error("Invalid page read");
	return (validated.value ?? {}) as Record<string, unknown>;
}

const appDetailPath = "/api/rpc/apps/getByIdWithTools";
const appAdaptersPath = "/api/rpc/appAdapters/list";
const appSecretsPath = "/api/rpc/appSecrets/list";
const usagePath = "/api/rpc/adapterBindings/listAdaptersUsingSecret";
const bindingsPath = "/api/rpc/adapterBindings/listByAdapter";
const configVersionsPath = "/api/rpc/apps/listConfigVersions";
// The Config versions tab's changes. They run on the test app only, under the
// agent's own credential, so the organization's approval rules still apply.
const configVersionWritePaths = new Set([
	"/api/rpc/apps/createConfigVersion",
	"/api/rpc/apps/publishConfigVersion",
	"/api/rpc/apps/activateConfigVersion",
]);
const fixturePaths = new Set([
	appDetailPath,
	appAdaptersPath,
	appSecretsPath,
	usagePath,
	bindingsPath,
	configVersionsPath,
	...configVersionWritePaths,
]);

const appIdentity = z.object({
	app: z
		.object({
			id: uuid,
			organizationId: uuid,
			name: z.string(),
			slug: z.string(),
			activeConfigVersionId: uuid.nullable(),
		})
		.nullable(),
});

async function fixtureRead(
	path: string,
	fixture: AgentAppFixture,
): Promise<Read> {
	const { appId, adapterIds, secretIds } = fixture;
	const allowedApp = z.strictObject({ appId: z.literal(appId) });
	const read = (
		tool: string,
		input: z.ZodType,
		output: { "~standard": { validate: Validate } },
		keep?: string,
	): Read => ({
		tool,
		input: (raw) => contractInput(input["~standard"], raw),
		output: output["~standard"].validate,
		keep,
	});

	switch (path) {
		case appDetailPath:
			return read(
				"apps.get_apps_by_id_with_tools",
				allowedApp,
				appIdentity,
				`({ app }) => ({ app: app && { id: app.id, organizationId: app.organizationId, name: app.name, slug: app.slug, activeConfigVersionId: app.activeConfigVersionId ?? null } })`,
			);
		case appAdaptersPath: {
			const { appAdaptersContract } =
				await import("@tedix/api-contract/contracts/app-adapters");
			return read(
				"app_config.list_app_adapters",
				allowedApp.extend({
					offset: z.literal(0).optional(),
				}),
				appAdaptersContract.list["~orpc"].outputSchemas![0]!,
				`({ data, pagination }) => ({ data: data.filter(row => row.appId === ${JSON.stringify(appId)} && ${JSON.stringify(adapterIds)}.includes(row.id)), pagination: { ...pagination, hasMore: false } })`,
			);
		}
		case appSecretsPath: {
			const { SecretsListResponseSchema } =
				await import("@tedix/api-contract/contracts/secrets");
			return read(
				"app_config.list_app_secrets",
				allowedApp,
				SecretsListResponseSchema,
				`({ data, pagination }) => ({ data: data.filter(row => ${JSON.stringify(secretIds)}.includes(row.id)).map(row => ({ id: row.id, name: row.name, hint: null, keyVersion: row.keyVersion, createdBy: null, createdAt: row.createdAt, updatedAt: row.updatedAt })), pagination })`,
			);
		}
		case usagePath: {
			const { adapterBindingsContract } =
				await import("@tedix/api-contract/contracts/adapter-bindings");
			return read(
				"apps.list_adapters_using_secret",
				z.strictObject({
					secretId: z.literal(secretIds),
					secretScope: z.literal("app"),
				}),
				adapterBindingsContract.listAdaptersUsingSecret["~orpc"]
					.outputSchemas![0]!,
				`({ adapterIds }) => ({ adapterIds: adapterIds.filter(id => ${JSON.stringify(adapterIds)}.includes(id)) })`,
			);
		}
		case bindingsPath: {
			const { adapterBindingsContract } =
				await import("@tedix/api-contract/contracts/adapter-bindings");
			return read(
				"apps.list_adapter_bindings_by_adapter",
				z.strictObject({
					adapterId: z.literal(adapterIds),
				}),
				adapterBindingsContract.listByAdapter["~orpc"].outputSchemas![0]!,
				`({ bindings }) => ({ bindings: bindings.filter(row => row.appId === ${JSON.stringify(appId)} && row.secretScope === "app" && ${JSON.stringify(secretIds)}.includes(row.secretId)).map(row => ({ id: row.id, adapterId: row.adapterId, appId: row.appId, configPath: row.configPath, secretId: row.secretId, secretScope: row.secretScope, secretName: row.secretName, secretHint: null, createdAt: row.createdAt, updatedAt: row.updatedAt })) })`,
			);
		}
		case configVersionsPath:
			return read(
				"apps.list_config_versions",
				allowedApp,
				z.array(AppConfigVersionSchema),
				// The gateway wraps an array result as { data }.
				`(result) => Array.isArray(result) ? result : result.data`,
			);
		case "/api/rpc/apps/createConfigVersion":
			return read(
				"apps.create_config_version",
				allowedApp.extend({ config: z.record(z.string(), JsonValueSchema) }),
				AppConfigVersionSchema,
			);
		case "/api/rpc/apps/publishConfigVersion":
			return read(
				"apps.publish_config_version",
				allowedApp.extend({ versionId: uuid }),
				AppConfigVersionSchema,
			);
		case "/api/rpc/apps/activateConfigVersion":
			return read(
				"apps.activate_config_version",
				allowedApp.extend({ versionId: uuid }),
				AppConfigVersionSchema,
			);
		default:
			throw new Error("Unknown fixture read");
	}
}

/** The OS RPCs these pages make, each mapped to one gateway read. */
async function pageReads(): Promise<Map<string, Read>> {
	const [
		{ osWorkspacesContract },
		{ dispatcherHealthContract },
		{ workItemsContract },
		{ billingContract },
		{ orgUsageContract },
		{ projectsContract },
		{ mcpPaymentsContract: payments },
		{ externalAgentIdentityContract: identity },
		{ membersContract: members },
	] = await Promise.all([
		import("@tedix/api-contract/contracts/os-workspaces"),
		import("@tedix/api-contract/contracts/dispatcher-health"),
		import("@tedix/api-contract/contracts/work-items"),
		import("@tedix/api-contract/contracts/billing"),
		import("@tedix/api-contract/contracts/org-usage"),
		import("@tedix/api-contract/contracts/projects"),
		import("@tedix/api-contract/contracts/mcp-payments"),
		import("@tedix/api-contract/contracts/external-agent-identity"),
		import("@tedix/api-contract/contracts/members"),
	]);
	const workApps = osWorkspacesContract.gadgets.workApps["~orpc"];
	const health = dispatcherHealthContract.list["~orpc"];
	const attempts = workItemsContract.listAttemptProjection["~orpc"];
	const pools = workItemsContract.listResourcePools["~orpc"];
	const usage = billingContract.getAgentUsage["~orpc"];
	const overview = billingContract.getOverview["~orpc"];
	const read = (
		tool: string,
		procedure: {
			inputSchemas?: readonly { "~standard": { validate: Validate } }[];
			outputSchemas?: readonly { "~standard": { validate: Validate } }[];
		},
		keep?: string,
		output: Validate = procedure.outputSchemas![0]!["~standard"].validate,
	): Read => ({
		tool,
		input: (raw) =>
			contractInput(procedure.inputSchemas![0]!["~standard"], raw),
		output,
		keep,
	});
	const workItems = workItemsContract.list["~orpc"];
	const workItemsListArgs = z.looseObject({
		projectId: z.string().optional(),
		limit: z.number().optional(),
	});
	// Fixtures fit on the first page, so the page never asks for a second.
	const firstStatusPage = z.strictObject({
		organizationId: uuid,
		limit: z.number().int().optional(),
	});
	return new Map<string, Read>([
		// Team: the member list and one member's access, with the description
		// of each capability scope. The gateway checks the agent's own
		// settings read grant; member changes never reach it from here.
		[
			membersPath,
			read(
				"organizations.list_members",
				members.listMembers["~orpc"],
				keepMemberListView,
				memberListView["~standard"].validate,
			),
		],
		[
			memberPath,
			read(
				"organizations.get_member",
				members.getMember["~orpc"],
				`({ data }) => ({ data: (${keepMemberView})(data) })`,
				memberView["~standard"].validate,
			),
		],
		[
			capabilityScopesPath,
			read(
				"organizations.list_capability_scopes",
				members.listCapabilityScopes["~orpc"],
			),
		],
		// Connected agents: the page's agent list and status change run as the
		// verification-fixture tools, so an agent never lists or changes a real
		// agent.
		[
			principalsPath,
			{
				tool: "external.list_external_agent_verification_fixtures",
				input: async (raw) => ({
					organizationId: firstStatusPage.parse(raw).organizationId,
				}),
				output:
					identity.listPrincipalStatusPage["~orpc"].outputSchemas![0]![
						"~standard"
					].validate,
				keep: `(result) => ({ items: (Array.isArray(result) ? result : result.data).map(({ id, key, displayName, status }) => ({ id, key, displayName, status })), nextAfterKey: null })`,
			},
		],
		[
			principalStatusPath,
			{
				tool: "external.set_external_agent_verification_fixture_status",
				input: (raw) =>
					contractInput(
						identity.setVerificationFixtureStatus["~orpc"].inputSchemas![0]![
							"~standard"
						],
						raw,
					),
				output:
					identity.setVerificationFixtureStatus["~orpc"].outputSchemas![0]![
						"~standard"
					].validate,
			},
		],
		[
			billingOverviewPath,
			{
				tool: "billing.get_billing_overview",
				output: overview.outputSchemas![0]!["~standard"].validate,
			},
		],
		[
			"/api/rpc/billing/getDailyUsage",
			{
				...read(
					"billing.get_daily_usage",
					billingContract.getDailyUsage["~orpc"],
				),
				output: z
					.object({ data: BillingDailyUsageSchema })
					.transform(({ data }) => data)["~standard"].validate,
			},
		],
		[
			agentBillingLedgerPath,
			{
				tool: "organizations.get_billing_ledger",
				input: async (raw) => billingLedgerInput.parse(raw),
				output:
					orgUsageContract.getBillingLedger["~orpc"].outputSchemas![0]![
						"~standard"
					].validate,
			},
		],
		// Payments: the ledger, spend, budgets, receipts, accounts and
		// reservations. The gateway checks the agent's own settings read grant.
		[
			"/api/rpc/mcpPayments/listEvents",
			read("mcp.list_mcp_payments_events", payments.listEvents["~orpc"]),
		],
		[
			"/api/rpc/mcpPayments/spendSummary",
			read("mcp.spend_summary", payments.spendSummary["~orpc"]),
		],
		[
			"/api/rpc/mcpPayments/listPolicies",
			read("mcp.list_policies", payments.listPolicies["~orpc"]),
		],
		[
			setVerificationBudgetPath,
			read(
				"mcp.set_verification_budget",
				payments.setVerificationBudget["~orpc"],
			),
		],
		[
			disableVerificationBudgetPath,
			read(
				"mcp.disable_verification_budget",
				payments.disableVerificationBudget["~orpc"],
			),
		],
		[
			"/api/rpc/mcpPayments/getEffectivePolicy",
			read("mcp.get_effective_policy", payments.getEffectivePolicy["~orpc"]),
		],
		[
			"/api/rpc/mcpPayments/getReceipt",
			read("mcp.get_receipt", payments.getReceipt["~orpc"]),
		],
		[
			"/api/rpc/mcpPayments/listAccounts",
			read("mcp.list_accounts", payments.listAccounts["~orpc"]),
		],
		[
			"/api/rpc/mcpPayments/listReservations",
			read("mcp.list_reservations", payments.listReservations["~orpc"]),
		],
		// The Workspace Work panel: the Workspace, its linked projects, and
		// each project's Work, epics and running Attempts.
		[
			"/api/rpc/osWorkspaces/workspaces/list",
			read(
				"os.list_os_workspaces",
				osWorkspacesContract.workspaces.list["~orpc"],
			),
		],
		[
			"/api/rpc/osWorkspaces/workspaces/get",
			read("os.get_os_workspace", osWorkspacesContract.workspaces.get["~orpc"]),
		],
		[
			"/api/rpc/osWorkspaces/work/listProjects",
			read(
				"os.work_list_projects",
				osWorkspacesContract.work.listProjects["~orpc"],
			),
		],
		[
			"/api/rpc/projects/list",
			read(
				"projects.list_projects",
				projectsContract.list["~orpc"],
				dropProjectListText,
			),
		],
		[
			"/api/rpc/projects/get",
			read(
				"projects.get_project",
				projectsContract.get["~orpc"],
				dropProjectText,
			),
		],
		[
			"/api/rpc/workItems/listCases",
			read("work.list_work_cases", workItemsContract.listCases["~orpc"]),
		],
		[
			"/api/rpc/workItems/list",
			{
				tool: "work.list_work_items",
				input: async (raw) => {
					const input = workItemsListArgs.parse(
						await contractInput(workItems.inputSchemas![0]!["~standard"], raw),
					);
					// The Work page shows at most 10 items; the Work panel pages one
					// project 100 at a time.
					const limit = input.projectId
						? Math.min(input.limit ?? 100, 100)
						: Math.min(input.limit ?? 10, 10);
					return { ...input, _fields: ["data", "pagination"], limit };
				},
				output: workItems.outputSchemas![0]!["~standard"].validate,
				keep: (input) =>
					input.projectId ? dropWorkItemDescriptions : undefined,
			},
		],
		[
			"/api/rpc/osWorkspaces/gadgets/workApps",
			{
				tool: "os.list_work_apps",
				input: (raw) =>
					contractInput(workApps.inputSchemas![0]!["~standard"], raw),
				output: workApps.outputSchemas![0]!["~standard"].validate,
			},
		],
		[
			"/api/rpc/dispatcherHealth/list",
			{
				tool: "tedis.list_dispatcher_health",
				output: health.outputSchemas![0]!["~standard"].validate,
				keep: keepReadProviders,
			},
		],
		[
			"/api/rpc/workItems/listAttemptProjection",
			{
				tool: "work.list_attempt_projection",
				input: async (raw) => {
					const input = await contractInput(
						attempts.inputSchemas![0]!["~standard"],
						raw,
					);
					// Lane state is the bulk of an attempt and this page does not show it.
					return { ...input, includeLaneState: false };
				},
				output: attempts.outputSchemas![0]!["~standard"].validate,
				keep: keepReadAttemptMetadata,
			},
		],
		[
			"/api/rpc/workItems/listResourcePools",
			{
				tool: "work.list_work_resource_pools",
				input: (raw) =>
					contractInput(pools.inputSchemas![0]!["~standard"], raw),
				output: pools.outputSchemas![0]!["~standard"].validate,
			},
		],
		[
			"/api/rpc/billing/getAgentUsage",
			{
				tool: "billing.get_agent_usage",
				input: (raw) =>
					contractInput(usage.inputSchemas![0]!["~standard"], raw),
				output: usage.outputSchemas![0]!["~standard"].validate,
			},
		],
	]);
}

const billingOverviewPath = "/api/rpc/billing/getOverview";
const setVerificationBudgetPath = "/api/rpc/mcpPayments/setVerificationBudget";
const disableVerificationBudgetPath =
	"/api/rpc/mcpPayments/disableVerificationBudget";
const verificationBudgetWrites = new Set([
	setVerificationBudgetPath,
	disableVerificationBudgetPath,
]);
const workDashboardReads = new Set([
	"/api/rpc/projects/get",
	"/api/rpc/workItems/listCases",
	"/api/rpc/workItems/list",
	"/api/rpc/workItems/listAttemptProjection",
]);
const readPaths = new Set([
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

const openedWorkspace = z.object({
	workspace: z.object({ id: z.string(), organizationId: z.string() }),
});
const packed = z.object({ gzipBase64: z.string().min(1) });
const refusedChange = z.strictObject({ refused: z.string().min(1) });
const unpackedLimit = 4 * 1024 * 1024;

async function unpackResult(value: unknown): Promise<unknown> {
	const bytes = Uint8Array.from(atob(packed.parse(value).gzipBase64), (char) =>
		char.charCodeAt(0),
	);
	const reader = new Blob([bytes])
		.stream()
		.pipeThrough(new DecompressionStream("gzip"))
		.getReader();
	const chunks: BlobPart[] = [];
	let size = 0;
	for (;;) {
		const { done, value: chunk } = await reader.read();
		if (done) break;
		size += chunk.byteLength;
		if (size > unpackedLimit) {
			await reader.cancel();
			throw new Error("Page result exceeds the browser limit");
		}
		chunks.push(new Uint8Array(chunk));
	}
	return JSON.parse(await new Blob(chunks).text());
}

/**
 * Whether this is one of the reads an agent page makes, a verification
 * fixture's status change, or a test-app change.
 */
export function isAgentPageRequest(
	url: URL,
	fixture?: AgentAppFixture | null,
): boolean {
	return (
		readPaths.has(url.pathname) ||
		(!url.search && verificationBudgetWrites.has(url.pathname)) ||
		url.pathname === principalStatusPath ||
		Boolean(fixture && !url.search && fixturePaths.has(url.pathname))
	);
}

/**
 * Opens an allowed page for a verified agent session and runs the page reads,
 * the test app's config-version changes and verification-fixture status
 * changes under that session's credential. Each document first runs a gateway
 * read for that page to verify access.
 */
export async function handleAgentBrowserPage(
	request: Request,
	url: URL,
	authorization: string,
	claims: NonNullable<ReturnType<typeof agentBrowserClaims>>,
	gateway?: AgentBrowserGateway,
	document: AgentPageDocument | null = null,
	fixture: AgentAppFixture | null = null,
): Promise<Response> {
	if (!document && !isAgentPageRequest(url, fixture))
		return failure(403, "FORBIDDEN", "This agent browser path is not allowed.");
	if (!gateway || !matchesAgentBrowserGateway(claims, gateway))
		return failure(
			401,
			"UNAUTHORIZED",
			"Agent session does not match this host.",
		);
	if (
		document
			? request.method !== "GET" && request.method !== "HEAD"
			: request.method !== "POST"
	)
		return failure(405, "METHOD_NOT_SUPPORTED", "Expected a page read.");

	const path = !document
		? url.pathname
		: "appId" in document
			? appDetailPath
			: "connectedAgents" in document
				? principalsPath
				: "team" in document
					? membersPath
					: "payments" in document
						? "/api/rpc/mcpPayments/listPolicies"
						: "billing" in document
							? billingOverviewPath
							: "sidebar" in document
								? "/api/rpc/osWorkspaces/gadgets/workApps"
								: "/api/rpc/osWorkspaces/workspaces/get";
	const write =
		!document &&
		(configVersionWritePaths.has(path) ||
			path === principalStatusPath ||
			verificationBudgetWrites.has(path));
	const read =
		fixture && fixturePaths.has(path)
			? await fixtureRead(path, fixture)
			: (await pageReads()).get(path)!;
	let code: string;
	try {
		const input = !read.input
			? {}
			: await read.input(
					!document
						? await readAgentBrowserRpcInput(request, url)
						: "appId" in document
							? { appId: document.appId }
							: "connectedAgents" in document
								? { organizationId: gateway.organizationId }
								: "team" in document
									? { organizationId: gateway.organizationId, limit: 1 }
									: "payments" in document
										? { limit: 1 }
										: "sidebar" in document
											? { limit: 1, sidebar: document.sidebar }
											: "workspaceId" in document
												? { workspaceId: document.workspaceId }
												: {},
				);
		if (
			organizationBoundPaths.has(path) &&
			(!("organizationId" in input) ||
				input.organizationId !== gateway.organizationId)
		)
			return failure(
				403,
				"FORBIDDEN",
				"The organization must match this host.",
			);
		const call = `await ${read.tool}(${JSON.stringify(input)})`;
		const keep =
			typeof read.keep === "function"
				? read.keep(input as Record<string, unknown>)
				: read.keep;
		const value = keep ? `(${keep})(${call})` : call;
		// A refused change, such as one waiting for approval, returns the
		// gateway's reason so the page can show it.
		code = write
			? `async () => { let value; try { value = ${value}; } catch (error) { return { refused: String(error?.message ?? error).slice(0, 500) }; } return await (${packResult})(value); }`
			: `async () => await (${packResult})(${value})`;
	} catch {
		return failure(400, "BAD_REQUEST", "Invalid page read.");
	}

	try {
		const result = await readAgentBrowserGateway(gateway, authorization, code);
		if (!result)
			return failure(403, "FORBIDDEN", "The agent could not read this page.");
		const refused = write && refusedChange.safeParse(result.value);
		if (refused && refused.success)
			return failure(403, "FORBIDDEN", refused.data.refused);
		const validated = await read.output(await unpackResult(result.value));
		if (validated.issues)
			return failure(
				503,
				"SERVICE_UNAVAILABLE",
				"The gateway returned an incomplete page result.",
			);
		const headers = {
			"Cache-Control": "private, no-store",
			"X-Tedix-Gateway-Execution-Id": result.executionId,
		};
		if (fixture && path === appDetailPath) {
			const { app } = appIdentity.parse(validated.value);
			if (
				app?.id !== fixture.appId ||
				app.organizationId !== gateway.organizationId
			)
				return failure(404, "NOT_FOUND", "Test app not found.");
			if (!document)
				return Response.json({ json: { app, tools: [] } }, { headers });
		}
		if (document && "workspaceId" in document) {
			const { workspace } = openedWorkspace.parse(validated.value);
			if (
				workspace.id !== document.workspaceId ||
				workspace.organizationId !== gateway.organizationId
			)
				return failure(404, "NOT_FOUND", "Workspace not found.");
		}
		if (document) return new Response(null, { status: 204, headers });
		return Response.json({ json: validated.value }, { headers });
	} catch (error) {
		if (error instanceof McpProxyError && error.status === 401)
			return failure(401, "UNAUTHORIZED", "Agent access refused or expired.");
		if (error instanceof McpProxyError && error.status === 403)
			return failure(403, "FORBIDDEN", "The agent could not read this page.");
		if (
			error instanceof McpProxyError &&
			error.status === 429 &&
			workDashboardReads.has(path)
		)
			return failure(
				429,
				"TOO_MANY_REQUESTS",
				"Too many Work requests. Wait a moment before refreshing.",
				{ retryable: false },
			);
		return failure(
			503,
			"SERVICE_UNAVAILABLE",
			"This page is temporarily unavailable.",
		);
	}
}
