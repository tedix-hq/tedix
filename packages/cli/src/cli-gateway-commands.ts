import { runCaptureCommand } from "./cli-capture-command";
import { runChannelCommand } from "./cli-channel-command";
import { runCodeCommand } from "./cli-code-command";
import {
	runGatewayFactory,
	runGatewayFlow,
	runGatewayObserver,
	runGatewaySkill,
	runGatewayWorkflow,
} from "./cli-gateway-automation-commands";
import {
	runGatewayAttention,
	runGatewayCapabilities,
	runGatewayDecide,
	runGatewayEvents,
	runGatewayMachines,
	runGatewayMembers,
	runGatewayMemory,
	runGatewayOutputShow,
	runGatewayProviders,
	runGatewayRoles,
	runGatewayRules,
	runGatewaySupervisorActivity,
} from "./cli-gateway-native-commands";
import {
	runGatewayApps,
	runGatewayAudit,
	runGatewayConnections,
	runGatewayGrowth,
	runGatewayHarness,
	runGatewayModels,
	runGatewayResidency,
	runGatewayUsage,
} from "./cli-gateway-org-commands";
import { runStatusCommand } from "./cli-status-command";
import { runWorkCommand } from "./cli-work-command";
import { findCommand } from "./commands";
import { reportSendResult } from "./commands-run-result";
import type { parseEventWebhook } from "./events";
import { resolveColorMode } from "./format-colors";
import type { TedixHomeClient } from "./home-client";
import { type parseMcpCallRequest, runMcpCall } from "./mcp-call";
import { listWorkspaceOutputs, type parseOutputListRequest } from "./output";
import type { parseOutputShow } from "./output-show";
import {
	type AuthResolution,
	type CliOptions,
	firstWord,
	INTERACTIVE_COMMANDS,
} from "./shared";
import { runTediCommand, runTedisCommand } from "./tedi";
import { buildContext, buildOps } from "./turn-context";

/**
 * Split a one-shot prompt that is really a slash command into its name and
 * remaining arguments. Returns undefined for ordinary prose, and for bare "/"
 * or a leading path like "/Users/..." so real prompts are never hijacked.
 */
function parseSlashPrompt(
	prompt: string,
): { name: string; rest: string } | undefined {
	const trimmed = prompt.trim();
	if (!trimmed.startsWith("/")) return undefined;
	const [name, rest] = firstWord(trimmed.slice(1));
	if (!name || !/^[a-z][a-z0-9-]*$/i.test(name)) return undefined;
	return { name: name.toLowerCase(), rest: rest.trim() };
}

/**
 * Explain an unresolved slash command instead of delegating its text. REPL-only
 * verbs get named as such so the caller knows the command exists but the
 * surface does not.
 */
function slashCommandError(name: string): string {
	const replOnly = INTERACTIVE_COMMANDS.some(
		(command) => command.name === name,
	);
	if (replOnly) {
		return `"/${name}" is an interactive-only command. Run \`tedix\` and use /${name} there. It was NOT sent to Home as a message.`;
	}
	return `Unknown command "/${name}". Run \`tedix --help\` for available commands, or drop the leading "/" to send it to Home as a message.`;
}

export async function dispatchGatewayCommand({
	command,
	options,
	spec,
	client,
	auth,
	workspaceName,
	targetWorkspace,
	signal,
	canRecordScope,
	supervisorActivity,
	mcpRequest,
	eventWebhook,
	outputRequest,
	outputListRequest,
}: {
	command: string;
	options: CliOptions;
	spec: ReturnType<typeof findCommand>;
	client: TedixHomeClient;
	auth: AuthResolution;
	workspaceName: string;
	targetWorkspace: string;
	signal: AbortSignal;
	canRecordScope: boolean;
	supervisorActivity: boolean;
	mcpRequest: ReturnType<typeof parseMcpCallRequest> | undefined;
	eventWebhook: ReturnType<typeof parseEventWebhook> | undefined;
	outputRequest: ReturnType<typeof parseOutputShow> | undefined;
	outputListRequest: ReturnType<typeof parseOutputListRequest> | undefined;
}) {
	const color = resolveColorMode({
		json: options.json,
		noColor: options.noColor,
	});
	const ops = buildOps(client, options, color);
	const ctx = buildContext(client, ops, options, color);
	if (command === "capture")
		return runCaptureCommand(client, options, workspaceName);
	if (command === "status")
		return runStatusCommand(
			client,
			options,
			workspaceName,
			targetWorkspace,
			auth.source,
			signal,
		);
	if (command === "code")
		return runCodeCommand(client, options, workspaceName, canRecordScope);
	if (command === "channel") return runChannelCommand(client, options, signal);
	if (mcpRequest) {
		// Raw JSON-RPC against the selected gateway. Auth stays inside the
		// client, so a caller reaches new protocol methods (events/list,
		// events/poll) without ever handling the token.
		console.log(await runMcpCall(client, mcpRequest, signal));
		return;
	}
	if (command === "flow")
		return runGatewayFlow(client, options, color, workspaceName);

	const nativeScope = {
		client,
		options,
		workspace: targetWorkspace,
		authSource: auth.source,
		signal,
	};
	if (command === "decide") return runGatewayDecide(nativeScope);
	if (command === "deck" || command === "feed")
		return runGatewayAttention(command, nativeScope);
	if (command === "members") return runGatewayMembers(nativeScope);
	if (command === "rules") return runGatewayRules(nativeScope);
	if (command === "capabilities") return runGatewayCapabilities(nativeScope);
	if (command === "providers") return runGatewayProviders(nativeScope);
	if (command === "machines") return runGatewayMachines(nativeScope);
	if (command === "memory") return runGatewayMemory(nativeScope);
	if (supervisorActivity) return runGatewaySupervisorActivity(nativeScope);
	if (command === "events") return runGatewayEvents(nativeScope, eventWebhook);
	if (command === "roles") return runGatewayRoles(nativeScope);
	if (outputRequest) return runGatewayOutputShow(nativeScope, outputRequest);
	if (command === "skill")
		return runGatewaySkill(client, options, color, workspaceName);
	if (command === "audit") return runGatewayAudit(client, options);
	if (command === "residency") return runGatewayResidency(client, options);
	if (command === "harness") return runGatewayHarness(client, options);
	if (command === "connections") return runGatewayConnections(client, options);
	if (outputListRequest) {
		console.log(await listWorkspaceOutputs(client, outputListRequest));
		return;
	}
	if (command === "growth") return runGatewayGrowth(client, options);
	if (command === "apps") return runGatewayApps(client, options);
	if (command === "models") return runGatewayModels(client, options);
	if (command === "usage") return runGatewayUsage(client, options);
	if (command === "factory") return runGatewayFactory(client, options, color);
	if (command === "observer") return runGatewayObserver(client, options, color);
	if (command === "workflow") return runGatewayWorkflow(client, options, color);
	if (command === "work")
		return runWorkCommand(
			client,
			options,
			color,
			workspaceName,
			targetWorkspace,
			auth,
			canRecordScope,
			signal,
		);
	if (command === "tedis") {
		process.exitCode = await runTedisCommand(options.prompt, ctx, options);
		return;
	}
	if (command === "tedi") {
		process.exitCode = await runTediCommand(options.prompt, ctx, options, auth);
		return;
	}
	if (spec) {
		process.exitCode = await spec.handler(options.prompt?.trim() ?? "", ctx);
		return;
	}
	if (options.prompt && (command !== "ask" || options.prompt.trim())) {
		// Resolve a slash command or refuse it before sending a prompt to Home.
		const slash = parseSlashPrompt(options.prompt);
		if (slash) {
			const slashSpec = findCommand(slash.name);
			if (slashSpec) {
				process.exitCode = await slashSpec.handler(slash.rest, ctx);
				return;
			}
			throw new Error(slashCommandError(slash.name));
		}
		process.exitCode = reportSendResult(await ops.send(options.prompt), ctx);
		return;
	}
	const { runInteractive } = await import("./interactive");
	await runInteractive(ctx, options.conversationId, options, command === "ask");
}
