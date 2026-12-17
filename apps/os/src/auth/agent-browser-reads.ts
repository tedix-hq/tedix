import { AppConfigVersionSchema } from "@tedix/api-contract/schemas/app";
import { BillingDailyUsageSchema } from "@tedix/api-contract/schemas/billing";
import {
	JsonValueSchema,
	PaginationMetaSchema,
} from "@tedix/api-contract/schemas/common";
import * as z from "zod";
import { agentTeamMemberSchema } from "../shared/agent-team-member";
import type { AgentAppFixture } from "./agent-browser-documents";

const uuid = z.uuid();

export const agentBillingLedgerPath = "/api/rpc/orgUsage/getBillingLedger";
export const principalsPath =
	"/api/rpc/externalAgentIdentity/listPrincipalStatusPage";
// The Agent status controls' change. An agent's request runs as the fixture
// change, which the API allows only on a verification fixture other than the
// agent itself, and only between active and suspended.
export const principalStatusPath =
	"/api/rpc/externalAgentIdentity/setPrincipalStatus";
export const membersPath = "/api/rpc/members/listMembers";
const memberPath = "/api/rpc/members/getMember";
const capabilityScopesPath = "/api/rpc/members/listCapabilityScopes";
/** Reads and changes whose organization must be this host's organization. */
export const organizationBoundPaths = new Set([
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

export const billingOverviewPath = "/api/rpc/billing/getOverview";
const setVerificationBudgetPath = "/api/rpc/mcpPayments/setVerificationBudget";
const disableVerificationBudgetPath =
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

const keepReadProviders = `(result) => ({ ...result, data: result.data.map((row) => row.duty?.providers ? { ...row, duty: { ...row.duty, providers: row.duty.providers.map(({ id, name, connected, planUsage }) => ({ id, name, connected, planUsage })) } } : row) })`;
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

export const appDetailPath = "/api/rpc/apps/getByIdWithTools";
const appAdaptersPath = "/api/rpc/appAdapters/list";
const appSecretsPath = "/api/rpc/appSecrets/list";
const usagePath = "/api/rpc/adapterBindings/listAdaptersUsingSecret";
const bindingsPath = "/api/rpc/adapterBindings/listByAdapter";
const configVersionsPath = "/api/rpc/apps/listConfigVersions";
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

export const appIdentity = z.object({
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

export async function fixtureRead(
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
	input: (raw) => contractInput(procedure.inputSchemas![0]!["~standard"], raw),
	output,
	keep,
});

// Team: the member list and one member's access, with the description
// of each capability scope. The gateway checks the agent's own
// settings read grant; member changes never reach it from here.
function teamReads(
	members: typeof import("@tedix/api-contract/contracts/members").membersContract,
): [string, Read][] {
	return [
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
	];
}

// Connected agents: the page's agent list and status change run as the
// verification-fixture tools, so an agent never lists or changes a real
// agent.
function connectedAgentsReads(
	identity: typeof import("@tedix/api-contract/contracts/external-agent-identity").externalAgentIdentityContract,
): [string, Read][] {
	// Fixtures fit on the first page, so the page never asks for a second.
	const firstStatusPage = z.strictObject({
		organizationId: uuid,
		limit: z.number().int().optional(),
	});
	return [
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
	];
}

function billingReads(
	billingContract: typeof import("@tedix/api-contract/contracts/billing").billingContract,
	orgUsageContract: typeof import("@tedix/api-contract/contracts/org-usage").orgUsageContract,
): [string, Read][] {
	const overview = billingContract.getOverview["~orpc"];
	return [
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
	];
}

// Payments: the ledger, spend, budgets, receipts, accounts and
// reservations. The gateway checks the agent's own settings read grant.
function paymentsReads(
	payments: typeof import("@tedix/api-contract/contracts/mcp-payments").mcpPaymentsContract,
): [string, Read][] {
	return [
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
	];
}

// The Workspace Work panel: the Workspace, its linked projects, and
// each project's Work, epics and running Attempts.
function workspaceReads(
	osWorkspacesContract: typeof import("@tedix/api-contract/contracts/os-workspaces").osWorkspacesContract,
	projectsContract: typeof import("@tedix/api-contract/contracts/projects").projectsContract,
	workItemsContract: typeof import("@tedix/api-contract/contracts/work-items").workItemsContract,
): [string, Read][] {
	const attempts = workItemsContract.listAttemptProjection["~orpc"];
	const workItems = workItemsContract.list["~orpc"];
	const workItemsListArgs = z.looseObject({
		projectId: z.string().optional(),
		limit: z.number().optional(),
	});
	return [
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
				"os.list_workspace_work_projects",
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
	];
}

function computersReads(
	osWorkspacesContract: typeof import("@tedix/api-contract/contracts/os-workspaces").osWorkspacesContract,
	dispatcherHealthContract: typeof import("@tedix/api-contract/contracts/dispatcher-health").dispatcherHealthContract,
	workItemsContract: typeof import("@tedix/api-contract/contracts/work-items").workItemsContract,
): [string, Read][] {
	const workApps = osWorkspacesContract.gadgets.workApps["~orpc"];
	const health = dispatcherHealthContract.list["~orpc"];
	const pools = workItemsContract.listResourcePools["~orpc"];
	return [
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
			"/api/rpc/workItems/listResourcePools",
			{
				tool: "work.list_work_resource_pools",
				input: (raw) =>
					contractInput(pools.inputSchemas![0]!["~standard"], raw),
				output: pools.outputSchemas![0]!["~standard"].validate,
			},
		],
	];
}

function usageReads(
	billingContract: typeof import("@tedix/api-contract/contracts/billing").billingContract,
): [string, Read][] {
	const usage = billingContract.getAgentUsage["~orpc"];
	return [
		[
			"/api/rpc/billing/getAgentUsage",
			{
				tool: "billing.get_agent_usage",
				input: (raw) =>
					contractInput(usage.inputSchemas![0]!["~standard"], raw),
				output: usage.outputSchemas![0]!["~standard"].validate,
			},
		],
	];
}

/** The OS RPCs these pages make, each mapped to one gateway read. */
export async function pageReads(): Promise<Map<string, Read>> {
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
	return new Map([
		...teamReads(members),
		...connectedAgentsReads(identity),
		...billingReads(billingContract, orgUsageContract),
		...paymentsReads(payments),
		...workspaceReads(
			osWorkspacesContract,
			projectsContract,
			workItemsContract,
		),
		...computersReads(
			osWorkspacesContract,
			dispatcherHealthContract,
			workItemsContract,
		),
		...usageReads(billingContract),
	]);
}
