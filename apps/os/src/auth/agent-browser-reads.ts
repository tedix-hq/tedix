import { PaginationMetaSchema } from "@tedix/api-contract/schemas/common";
import * as z from "zod";
import { agentTeamMemberSchema } from "../shared/agent-team-member";
import {
	capabilityScopesPath,
	memberPath,
	membersPath,
	principalsPath,
	principalStatusPath,
} from "./agent-browser-read-paths";

export {
	membersPath,
	organizationBoundPaths,
	principalsPath,
	principalStatusPath,
	readPaths,
	workDashboardReads,
} from "./agent-browser-read-paths";

const uuid = z.uuid();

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
	fields?: string[];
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
			{
				...read(
					"os.list_os_workspaces",
					osWorkspacesContract.workspaces.list["~orpc"],
				),
				fields: ["items", "truncated"],
			},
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
			{
				...read(
					"projects.list_projects",
					projectsContract.list["~orpc"],
					dropProjectListText,
				),
				fields: ["data", "pagination"],
			},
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

/** The OS RPCs these pages make, each mapped to one gateway read. */
export async function pageReads(): Promise<Map<string, Read>> {
	const [
		{ osWorkspacesContract },
		{ dispatcherHealthContract },
		{ workItemsContract },
		{ projectsContract },
		{ externalAgentIdentityContract: identity },
		{ membersContract: members },
	] = await Promise.all([
		import("@tedix/api-contract/contracts/os-workspaces"),
		import("@tedix/api-contract/contracts/dispatcher-health"),
		import("@tedix/api-contract/contracts/work-items"),
		import("@tedix/api-contract/contracts/projects"),
		import("@tedix/api-contract/contracts/external-agent-identity"),
		import("@tedix/api-contract/contracts/members"),
	]);
	return new Map([
		...teamReads(members),
		...connectedAgentsReads(identity),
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
	]);
}
