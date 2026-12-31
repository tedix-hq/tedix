import "@orpc/openapi/extensions/route";
import "../utils/mcp-route-meta";
import { eventIterator, oc } from "@orpc/contract";
import { baseErrors } from "../errors";
import {
	DispatcherHealthReportSchema,
	LiveChangeEventSchema,
	WatchLiveChangesInputSchema,
	ListDispatcherHealthResultSchema,
	ReportDispatcherHealthInputSchema,
	SupervisorActivityResultSchema,
	verifySavedGatewayInputSchema,
} from "../schemas/dispatcher-health";
import {
	getRunnerPolicyInputSchema,
	getRunnerPolicyResultSchema,
	listRunnerPolicyRevisionsInputSchema,
	listRunnerPolicyRevisionsResultSchema,
	runnerPolicyRevisionSchema,
	refreshAzureCreditsInputSchema,
	refreshAzureCreditsResultSchema,
	setRunnerPolicyInputSchema,
} from "../schemas/runner-policy";
import {
	restoreRunnerProvidersInputSchema,
	testRunnerGatewayInputSchema,
	testRunnerGatewayResultSchema,
	verifySavedGatewayResultSchema,
	testProviderKeyInputSchema,
	testProviderKeyResultSchema,
	listProviderKeyModelsInputSchema,
	listProviderKeyModelsResultSchema,
	providerKeySpendInputSchema,
	providerKeySpendResultSchema,
} from "../schemas/runner-provider-io";
import { importOpenCodeGatewaysInputSchema } from "../schemas/runner-providers";
import * as z from "zod";
import { signedInOnly } from "../utils/signed-in-route";
import {
	ListRunnerThroughputInputSchema,
	ListRunnerThroughputResultSchema,
	ReportRunnerThroughputInputSchema,
} from "../schemas/runner-throughput";
import { RunnerRulesResultSchema } from "../schemas/runner-rules";
import {
	PLATFORM_CHECK_TOOL,
	PlatformCheckFixtureSchema,
	PlatformCheckInputSchema,
} from "../schemas/platform-check-verification";

export const dispatcherHealthContract = oc
	.route({ tags: ["dispatcher-health"], prefix: "/dispatcher-health" })
	.errors(baseErrors)
	.router({
		report: oc
			.route({
				mcp: { nameScopes: { report_dispatcher_health: "mcp:work" } },
				method: "POST",
				path: "/reports",
				summary: "Report current dispatcher lane health",
			})
			.input(ReportDispatcherHealthInputSchema)
			.output(DispatcherHealthReportSchema),
		list: oc
			.route({
				mcp: { nameScopes: { list_dispatcher_health: "mcp:work" } },
				method: "GET",
				path: "/reports",
				summary: "List current dispatcher lane health",
				description:
					"Each runner lane's latest report, with stale and ageSeconds for missed heartbeats. The supervisor row (executor `supervisor`) carries duty.machineEvents: counts and recent watchdog kills, runner exits, supervisor restarts, failed health reports and CLI updates, plus each runner checkout's push queue depth. Plan allowance readings (used shares, pace, forecasts and resets) are included only for a caller with billing access; tedis never get them.",
			})
			.output(ListDispatcherHealthResultSchema),
		watchSupervisor: oc
			.route({
				method: "GET",
				path: "/supervisor/changes",
				summary: "Follow live Work and Activity change notices",
				// A live event stream for open Tedix OS screens; a tool call cannot hold it open. Agents read the same state with get_supervisor_activity.
				mcp: { hidden: true },
			})
			.input(WatchLiveChangesInputSchema)
			.output(eventIterator(LiveChangeEventSchema)),
		getSupervisorActivity: oc
			.route({
				mcp: {
					tool: "get_supervisor_activity",
					kind: "read",
					endpointScope: "mcp:work.read",
				},
				method: "GET",
				path: "/supervisor/activity",
				summary: "Read live deployments and recent routing decisions",
				description:
					"List deployments and the latest Work Item routing decisions since the requested time. Both start at midnight UTC today when since is omitted.",
			})
			.input(
				z.object({
					since: z.iso
						.datetime()
						.optional()
						.describe(
							"UTC ISO-8601 time ending in Z, within the last 48 hours",
						),
				}),
			)
			.output(SupervisorActivityResultSchema),
		reportRunnerThroughput: oc
			.route({
				mcp: {
					tool: "report_runner_throughput",
					kind: "write",
					endpointScope: "mcp:work.write",
				},
				method: "POST",
				path: "/runner-throughput",
				summary: "Report hourly runner throughput snapshots for a machine",
			})
			.input(ReportRunnerThroughputInputSchema)
			.output(z.strictObject({ recorded: z.literal(true) })),
		listRunnerThroughput: oc
			.route({
				mcp: {
					tool: "list_runner_throughput",
					kind: "read",
					endpointScope: "mcp:work.read",
				},
				method: "GET",
				path: "/runner-throughput",
				summary: "List recent hourly runner throughput for a machine",
				description:
					"Read UTC hours with recorded runner activity or awake time. Awake seconds are an observed lower bound across the machine's lanes. Work types and routes count admissions. Skip and deferral counts show the five most frequent categories of each per hour. routePicks reports Clef's picks over the same hours against the runner's menu order: how many went to the route listed first, the count at each menu position, and each route's share.",
			})
			.input(ListRunnerThroughputInputSchema)
			.output(ListRunnerThroughputResultSchema),
		getRunnerPolicy: oc
			.route({
				mcp: {
					tool: "get_runner_policy",
					nameScopes: { get_runner_policy: "mcp:work" },
				},
				method: "GET",
				path: "/runner-policy",
				summary: "Read the organization's current runner policy",
				description:
					"Prepaid provider balances (creditPool) are left out for agents and for people without billing access. Set includeTemporaryPaceLead to read the temporary subscription lead.",
			})
			.input(getRunnerPolicyInputSchema)
			.output(getRunnerPolicyResultSchema),
		listRunnerPolicyRevisions: oc
			.route({
				mcp: {
					tool: "list_runner_policy_revisions",
					nameScopes: { list_runner_policy_revisions: "mcp:work" },
				},
				method: "GET",
				path: "/runner-policy/revisions",
				summary: "List runner policy revisions with who changed them and when",
				description:
					"Set includeTemporaryPaceLead to include temporary subscription leads, and includeLimits to include computer limits and the personal reserve.",
			})
			.input(listRunnerPolicyRevisionsInputSchema)
			.output(listRunnerPolicyRevisionsResultSchema),
		refreshAzureCredits: oc
			.route({
				mcp: {
					tool: "sync_azure_credits",
					nameScopes: { sync_azure_credits: "mcp:work" },
				},
				tags: [signedInOnly("owner")],
				method: "POST",
				path: "/runner-policy/refresh-azure-credits",
				summary:
					"Refresh one configured Azure billing profile balance as an organization owner",
			})
			.input(refreshAzureCreditsInputSchema)
			.output(refreshAzureCreditsResultSchema),
		setRunnerPolicy: oc
			.route({
				mcp: {
					tool: "set_runner_policy",
					nameScopes: { set_runner_policy: "mcp:work" },
				},
				tags: [signedInOnly("admin-or-owner")],
				method: "POST",
				path: "/runner-policy",
				summary: "Save a runner policy revision",
				description:
					"Owners can edit runner policy. Admins can add own-key providers, change the temporary subscription lead, or change the machine write tools setting themselves in Tedix OS; an agent on an admin's sign-in cannot.",
			})
			.input(setRunnerPolicyInputSchema)
			.output(runnerPolicyRevisionSchema),
		restoreRunnerProviders: oc
			.route({
				tags: [signedInOnly("admin-or-owner")],
				method: "POST",
				path: "/runner-policy/providers/restore",
				summary: "Restore providers from an earlier runner policy revision",
				// Provider restore and credential import require a signed-in owner or admin in Tedix OS.
				mcp: { hidden: true },
			})
			.input(restoreRunnerProvidersInputSchema)
			.output(runnerPolicyRevisionSchema),
		importOpenCodeGateways: oc
			.route({
				tags: [signedInOnly("admin-or-owner")],
				method: "POST",
				path: "/runner-policy/import-opencode",
				summary: "Add new OpenCode gateways and store their keys encrypted",
				// Provider restore and credential import require a signed-in owner or admin in Tedix OS.
				mcp: { hidden: true },
			})
			.input(importOpenCodeGatewaysInputSchema)
			.output(runnerPolicyRevisionSchema),
		testRunnerGateway: oc
			.route({
				mcp: {
					tool: "test_runner_gateway",
					nameScopes: { test_runner_gateway: "mcp:work" },
				},
				tags: [signedInOnly("owner")],
				method: "POST",
				path: "/runner-policy/test-gateway",
				summary:
					"List a customer AI gateway's models and run one live test call",
				description:
					"Uses the entered key and header values, or the named organization secrets when a saved gateway at the same address already uses them, lists the gateway's models where it has a list, and sends one short chat call. A saved secret is refused for any other address. The key is never returned.",
			})
			.input(testRunnerGatewayInputSchema)
			.output(testRunnerGatewayResultSchema),
		readPlatformCheckFixture: oc
			.route({
				mcp: {
					hidden: true,
					endpointScope: "mcp:work.read",
					nameScopes: { [PLATFORM_CHECK_TOOL.name]: "mcp:work.read" },
				},
				method: "POST",
				path: "/platform-check-fixture",
				summary: "Read the fixture granted to an active independent Check",
			})
			.input(PlatformCheckInputSchema)
			.output(PlatformCheckFixtureSchema),
		verifySavedGateway: oc
			.route({
				mcp: { endpointScope: "mcp:work.write" },
				method: "POST",
				path: "/runner-policy/verify-saved-gateway",
				summary: "Probe one saved gateway test fixture",
				description:
					"Run the provider test for a saved gateway fixture granted to this external agent. Returns the probe result and exact model to use for a separate Chat turn.",
			})
			.input(verifySavedGatewayInputSchema)
			.output(verifySavedGatewayResultSchema),
		testProviderKey: oc
			.route({
				mcp: {
					tool: "test_provider_key",
					nameScopes: { test_provider_key: "mcp:work" },
				},
				tags: [signedInOnly("admin-or-owner")],
				method: "POST",
				path: "/runner-policy/test-provider-key",
				summary: "Run one live test call with the organization's own model key",
				description:
					"Reads the key from the named organization secret and sends one short call to the vendor through Tedix's AI Gateway (Workers AI: the key's own account). A Bedrock key also reports its AWS account. The key is never returned.",
			})
			.input(testProviderKeyInputSchema)
			.output(testProviderKeyResultSchema),
		listProviderKeyModels: oc
			.route({
				mcp: { endpointScope: "mcp:work.write" },
				tags: [signedInOnly("owner")],
				method: "POST",
				path: "/runner-policy/provider-key-models",
				summary: "List models from a saved own-key provider",
			})
			.input(listProviderKeyModelsInputSchema)
			.output(listProviderKeyModelsResultSchema),
		getProviderKeySpend: oc
			.route({
				mcp: {
					tool: "get_provider_key_spend",
					nameScopes: { get_provider_key_spend: "mcp:work" },
				},
				method: "GET",
				path: "/runner-policy/provider-key-spend",
				summary: "This month's estimated spend of each own-key provider",
				description:
					"Sums priced own-key calls for the UTC month from the AI Gateway cost ledger and returns saved connection checks. runnerBedrock covers Attempt usage, including Bedrock calls made with credentials on the runner host. A runner-only read starts with at most one day and returns runnerRange for the window covered. Repeat each input in continuation to fetch missing sections or disjoint runner windows. A null runnerBedrock indicates no runner window was read. Unpriced calls are counted separately. People need billing access; tedis are refused.",
			})
			.input(providerKeySpendInputSchema)
			.output(providerKeySpendResultSchema),
		getRunnerRules: oc
			.route({
				mcp: { nameScopes: { get_runner_rules: "mcp:work" } },
				method: "GET",
				path: "/rules",
				summary:
					"Read the runner rules every organization inherits from the installation",
			})
			.output(RunnerRulesResultSchema),
	});
