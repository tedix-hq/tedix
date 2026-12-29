import { dispatcherHealthContract } from "@tedix/api-contract/contracts/dispatcher-health";
import type { ToolInputJsonSchema } from "@tedix/api-contract/schemas/tools";
import { procedureInputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { zodToToolInputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";
import {
	MUTATING,
	READ_ONLY,
	type TediToolSpec,
} from "./aggregate-tedis-shared";

const REPORT_DISPATCHER_HEALTH_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(dispatcherHealthContract.report),
);
const LIST_RUNNER_THROUGHPUT_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(dispatcherHealthContract.listRunnerThroughput),
);
const LIST_DISPATCHER_HEALTH_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(dispatcherHealthContract.list),
);
const GET_RUNNER_POLICY_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(dispatcherHealthContract.getRunnerPolicy),
);
const LIST_RUNNER_POLICY_REVISIONS_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(dispatcherHealthContract.listRunnerPolicyRevisions),
);
const SET_RUNNER_POLICY_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(dispatcherHealthContract.setRunnerPolicy),
);
const GET_RUNNER_RULES_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(dispatcherHealthContract.getRunnerRules),
);

export const WORK_ITEM_DISPATCHER_TOOLS: TediToolSpec[] = [
	{
		name: "report_dispatcher_health",
		remoteName: "report_dispatcher_health",
		description:
			"Replace this organization's current sanitized health report for one local dispatcher lane.",
		inputSchema: REPORT_DISPATCHER_HEALTH_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "dispatcherHealth/report",
		includeTediIdParam: false,
	},
	{
		name: "list_dispatcher_health",
		remoteName: "list_dispatcher_health",
		description:
			"List local dispatcher lane health, including the latest reported admission with its canonical Work Attempt state and outcome, observed holds and skips, and report staleness.",
		inputSchema: LIST_DISPATCHER_HEALTH_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "dispatcherHealth/list",
		includeTediIdParam: false,
	},
	{
		name: "list_runner_throughput",
		remoteName: "list_runner_throughput",
		description:
			"List a machine's recent hourly lane throughput and observed awake time for this organization.",
		inputSchema: LIST_RUNNER_THROUGHPUT_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "dispatcherHealth/listRunnerThroughput",
		includeTediIdParam: false,
	},
	{
		name: "get_runner_policy",
		remoteName: "get_runner_policy",
		description: "Read the organization's current runner policy.",
		inputSchema: GET_RUNNER_POLICY_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "dispatcherHealth/getRunnerPolicy",
		includeTediIdParam: false,
	},
	{
		name: "list_runner_policy_revisions",
		remoteName: "list_runner_policy_revisions",
		description: "List runner policy revisions and who saved them and when.",
		inputSchema: LIST_RUNNER_POLICY_REVISIONS_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "dispatcherHealth/listRunnerPolicyRevisions",
		includeTediIdParam: false,
	},
	{
		name: "sync_azure_credits",
		remoteName: "sync_azure_credits",
		description:
			"Refresh one configured Azure billing profile balance as an organization owner.",
		inputSchema: zodToToolInputJsonSchema(
			procedureInputSchema(dispatcherHealthContract.refreshAzureCredits),
		),
		annotations: MUTATING,
		rpcEndpoint: "dispatcherHealth/refreshAzureCredits",
		includeTediIdParam: false,
	},
	{
		name: "set_runner_policy",
		remoteName: "set_runner_policy",
		description:
			"Save the organization's runner policy as an owner. Set policy.newChatModelRef to an available own model for new chats and unpinned schedules, or null for Tedix's default.",
		inputSchema: SET_RUNNER_POLICY_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "dispatcherHealth/setRunnerPolicy",
		includeTediIdParam: false,
	},
	{
		name: "get_runner_rules",
		remoteName: "get_runner_rules",
		description:
			"Read the runner rules every organization inherits: the text each local runner briefs its runs with, and its published version. An organization's own rules skill adds to it.",
		inputSchema: GET_RUNNER_RULES_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "dispatcherHealth/getRunnerRules",
		includeTediIdParam: false,
	},
];
