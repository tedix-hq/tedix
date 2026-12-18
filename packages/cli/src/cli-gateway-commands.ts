import { runAttentionCommand } from "./attention";
import { runCapabilitiesCommand } from "./capabilities";
import {
	exportMemoryBundle,
	importMemoryBundle,
	readMemory,
	readMemoryRevisions,
} from "./memory";
import { runMemoryExpertise } from "./memory-expertise";
import { runMachinesCommand } from "./machines";
import { runAppsCommand } from "./apps-stats";
import { runMembersCommand } from "./members";
import { runProvidersCommand } from "./providers";
import { runRulesCommand } from "./rules";
import { runProviderEventsCommand } from "./provider-events";
import { type parseEventWebhook, runEventWebhook } from "./events";
import { runRolesCommand } from "./roles";
import { runDecideCommand } from "./decide";
import { findCommand } from "./commands";
import { reportSendResult } from "./commands-run-result";
import { runFlowCommand } from "./flow";
import { type parseMcpCallRequest, runMcpCall } from "./mcp-call";
import { resolveColorMode } from "./format-colors";
import { fileNativeBootstrapCache } from "./native-bootstrap-cache";
import type { TedixHomeClient } from "./home-client";
import { runSkillCommand } from "./skill";
import { type parseOutputShow, showOutput } from "./output-show";
import { callConfiguredNativeTool } from "./work-native";
import { runTediCommand, runTedisCommand } from "./tedi";
import { buildContext, buildOps } from "./turn-context";
import { runWorkflowCommand } from "./workflow";
import { runFactoryCommand } from "./factory";
import { runAuditCommand } from "./audit";
import { runResidencyCommand } from "./residency";
import { runGrowthCommand } from "./growth";
import { runHarnessCommand } from "./harness";
import { runOrgUsageCommand } from "./org-usage";
import { runModelsCommand } from "./models";
import { runConnectionsCommand } from "./connections";
import { listWorkspaceOutputs, type parseOutputListRequest } from "./output";
import { runObserverCommand } from "./repository-observer";
import {
	type AuthResolution,
	type CliOptions,
	firstWord,
	INTERACTIVE_COMMANDS,
} from "./shared";
import { runCaptureCommand } from "./cli-capture-command";
import { runStatusCommand } from "./cli-status-command";
import { runCodeCommand } from "./cli-code-command";
import { runChannelCommand } from "./cli-channel-command";
import { runWorkCommand } from "./cli-work-command";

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
	if (command === "flow") {
		// Ephemeral skill workflows — author a draft, run it, return only the
		// bounded result. Same gateway transport as `work`/`code`; the point is
		// that the workflow's steps never enter the caller's context window.
		process.exitCode = await runFlowCommand(options.prompt?.trim() ?? "", {
			client,
			color,
			json: options.json,
			workspace: workspaceName,
			flow: {
				...(options.flowFile ? { file: options.flowFile } : {}),
				...(options.flowSkill ? { skill: options.flowSkill } : {}),
				...(options.flowWatch ? { watch: options.flowWatch } : {}),
				...(options.workAs ? { as: options.workAs } : {}),
				...(options.flowParam ? { param: options.flowParam } : {}),
				...(options.flowParams ? { params: options.flowParams } : {}),
				...(options.flowTitle ? { title: options.flowTitle } : {}),
				...(options.workReason ? { reason: options.workReason } : {}),
				...(options.limit ? { limit: options.limit } : {}),
			},
		});
		return;
	}
	if (command === "decide") {
		process.exitCode = await runDecideCommand({
			client,
			json: options.json,
			positionals: options.positionals ?? [],
			limit: options.limit,
			workspace: targetWorkspace,
			mcpUrl: options.url,
			bootstrapCache: fileNativeBootstrapCache(),
			nativeCacheScope: JSON.stringify([targetWorkspace, auth.source]),
			signal,
		});
		return;
	}
	if (command === "deck" || command === "feed") {
		process.exitCode = await runAttentionCommand(command, {
			client,
			json: options.json,
			positionals: options.positionals ?? [],
			until: options.deckUntil,
			projectId: options.workProject,
			limit: options.limit,
			workspace: targetWorkspace,
			mcpUrl: options.url,
			bootstrapCache: fileNativeBootstrapCache(),
			nativeCacheScope: JSON.stringify([targetWorkspace, auth.source]),
			signal,
		});
		return;
	}
	if (command === "members") {
		process.exitCode = await runMembersCommand({
			client,
			json: options.json,
			positionals: options.positionals ?? [],
			limit: options.limit,
			offset: options.offset,
			workspace: targetWorkspace,
			mcpUrl: options.url,
			bootstrapCache: fileNativeBootstrapCache(),
			nativeCacheScope: JSON.stringify([targetWorkspace, auth.source]),
			signal,
		});
		return;
	}
	if (command === "rules") {
		process.exitCode = await runRulesCommand({
			client,
			json: options.json,
			positionals: options.positionals ?? [],
			limit: options.limit,
			offset: options.offset,
			workspace: targetWorkspace,
			mcpUrl: options.url,
			bootstrapCache: fileNativeBootstrapCache(),
			nativeCacheScope: JSON.stringify([targetWorkspace, auth.source]),
			signal,
		});
		return;
	}
	if (command === "capabilities") {
		process.exitCode = await runCapabilitiesCommand({
			client,
			json: options.json,
			positionals: options.positionals ?? [],
			workspace: targetWorkspace,
			mcpUrl: options.url,
			bootstrapCache: fileNativeBootstrapCache(),
			nativeCacheScope: JSON.stringify([targetWorkspace, auth.source]),
			signal,
		});
		return;
	}
	if (command === "providers") {
		process.exitCode = await runProvidersCommand({
			client,
			json: options.json,
			positionals: options.positionals ?? [],
			workspace: targetWorkspace,
			mcpUrl: options.url,
			bootstrapCache: fileNativeBootstrapCache(),
			nativeCacheScope: JSON.stringify([targetWorkspace, auth.source]),
			signal,
		});
		return;
	}
	if (command === "machines") {
		process.exitCode = await runMachinesCommand({
			client,
			json: options.json,
			positionals: options.positionals ?? [],
			limit: options.limit,
			cursor: options.cursor,
			workspace: targetWorkspace,
			mcpUrl: options.url,
			bootstrapCache: fileNativeBootstrapCache(),
			nativeCacheScope: JSON.stringify([targetWorkspace, auth.source]),
			signal,
		});
		return;
	}
	if (command === "memory") {
		if (options.positionals?.[0] === "expertise") {
			process.exitCode = await runMemoryExpertise({
				client,
				json: options.json,
				positionals: options.positionals,
			});
			return;
		}
		if (options.positionals?.[0] === "export") {
			console.log(
				await exportMemoryBundle(client, options.positionals, {
					...options.memoryTransfer,
					json: options.json,
				}),
			);
			return;
		}
		if (options.positionals?.[0] === "import") {
			console.log(
				await importMemoryBundle(client, options.positionals, {
					...options.memoryTransfer,
					json: options.json,
				}),
			);
			return;
		}
		if (options.positionals?.[0] === "revisions") {
			console.log(
				await readMemoryRevisions(client, options.positionals, options),
			);
			return;
		}
		console.log(
			await readMemory({
				client,
				json: options.json,
				positionals: options.positionals ?? [],
				workspace: targetWorkspace,
				mcpUrl: options.url,
				bootstrapCache: fileNativeBootstrapCache(),
				nativeCacheScope: JSON.stringify([targetWorkspace, auth.source]),
				signal,
			}),
		);
		return;
	}
	if (supervisorActivity) {
		const { readSupervisorActivity } = await import("./supervise-activity");
		console.log(
			await readSupervisorActivity(
				{
					client,
					workspace: targetWorkspace,
					mcpUrl: options.url,
					bootstrapCache: fileNativeBootstrapCache(),
					nativeCacheScope: JSON.stringify([targetWorkspace, auth.source]),
					signal,
				},
				options.json,
			),
		);
		return;
	}
	if (command === "events") {
		if (eventWebhook) {
			if (auth.source.startsWith("external-agent:"))
				throw new Error("Event webhooks require a human OAuth sign-in.");
			const result = await runEventWebhook(client, eventWebhook, {
				mcpUrl: options.url,
				signal,
			});
			if (options.json) console.log(JSON.stringify(result, null, 2));
			else if (eventWebhook.verb === "set") {
				for (const sub of result.subscriptions)
					console.log(
						`Subscribed to ${sub.name}. Renew before ${sub.refreshBefore}.`,
					);
			} else
				console.log(
					result.removed
						? "Event webhook removed."
						: "No event webhook saved for this sign-in on this machine.",
				);
			return;
		}
		process.exitCode = await runProviderEventsCommand({
			client,
			json: options.json,
			positionals: options.positionals ?? [],
			yes: options.yes,
			workspace: targetWorkspace,
			mcpUrl: options.url,
			bootstrapCache: fileNativeBootstrapCache(),
			nativeCacheScope: JSON.stringify([targetWorkspace, auth.source]),
			signal,
		});
		return;
	}
	if (command === "roles") {
		process.exitCode = await runRolesCommand({
			client,
			json: options.json,
			positionals: options.positionals ?? [],
			yes: options.yes,
			workspace: targetWorkspace,
			mcpUrl: options.url,
			bootstrapCache: fileNativeBootstrapCache(),
			nativeCacheScope: JSON.stringify([targetWorkspace, auth.source]),
			signal,
		});
		return;
	}
	if (outputRequest) {
		const ctx = {
			client,
			workspace: targetWorkspace,
			mcpUrl: options.url,
			bootstrapCache: fileNativeBootstrapCache(),
			nativeCacheScope: JSON.stringify([targetWorkspace, auth.source]),
			signal,
		};
		process.stdout.write(
			await showOutput(
				(callable, input) => callConfiguredNativeTool(ctx, callable, input),
				outputRequest,
				(message) => process.stderr.write(message),
			),
		);
		return;
	}
	if (command === "skill") {
		process.exitCode = await runSkillCommand(options.prompt?.trim() ?? "", {
			client,
			color,
			json: options.json,
			workspace: workspaceName,
			saveDir: options.skillSaveDir,
			...(options.limit ? { limit: options.limit } : {}),
			flow: {
				...(options.flowFile !== undefined ? { file: options.flowFile } : {}),
				...(options.flowFiles ? { files: options.flowFiles } : {}),
				...(options.flowWatch ? { watch: options.flowWatch } : {}),
				...(options.workAs ? { as: options.workAs } : {}),
				...(options.flowParam ? { param: options.flowParam } : {}),
				...(options.flowParams ? { params: options.flowParams } : {}),
				...(options.workReason ? { reason: options.workReason } : {}),
			},
		});
		return;
	}
	if (command === "audit") {
		process.exitCode = await runAuditCommand({
			client,
			json: options.json,
			positionals: options.positionals ?? [],
			limit: options.limit,
			cursor: options.cursor,
			audit: options.audit,
		});
		return;
	}
	if (command === "residency") {
		process.exitCode = await runResidencyCommand({
			client,
			json: options.json,
			positionals: options.positionals ?? [],
		});
		return;
	}
	if (command === "harness") {
		process.exitCode = await runHarnessCommand({
			client,
			json: options.json,
			positionals: options.positionals ?? [],
			limit: options.limit,
			base: options.harnessBase,
		});
		return;
	}
	if (command === "connections") {
		process.exitCode = await runConnectionsCommand({
			client,
			json: options.json,
			staleAccounts: options.staleAccounts,
			positionals: options.positionals ?? [],
		});
		return;
	}
	if (outputListRequest) {
		console.log(await listWorkspaceOutputs(client, outputListRequest));
		return;
	}
	if (command === "growth") {
		process.exitCode = await runGrowthCommand({
			client,
			json: options.json,
			positionals: options.positionals ?? [],
			limit: options.limit,
		});
		return;
	}
	if (command === "apps") {
		console.log(
			await runAppsCommand(client, options.positionals ?? [], {
				json: options.json,
				period: options.usagePeriod,
			}),
		);
		return;
	}
	if (command === "models") {
		console.log(
			await runModelsCommand(client, options.positionals ?? [], {
				json: options.json,
				provider: options.modelsProvider,
			}),
		);
		return;
	}
	if (command === "usage") {
		console.log(
			await runOrgUsageCommand(client, options.positionals ?? [], {
				json: options.json,
				period: options.usagePeriod,
				tediId: options.usageTedi,
				source: options.usageSource,
				model: options.usageModel,
				limit: options.limit,
			}),
		);
		return;
	}
	if (command === "factory") {
		process.exitCode = await runFactoryCommand(options.prompt?.trim() ?? "", {
			client,
			color,
			json: options.json,
			factory: {
				goal: options.factoryGoal,
				owner: options.factoryOwner,
				cadence: options.factoryCadence,
				everyHours: options.factoryEveryHours,
				output: options.factoryOutput,
				outputKind: options.factoryOutputKind,
				template: options.factoryTemplate,
				slug: options.factorySlug,
				name: options.factoryName,
				maxProposals: options.factoryMaxProposals,
				workspaceId: options.factoryWorkspaceId,
				project: options.workProject,
				dryRun: options.factoryDryRun,
				runs: options.limit,
			},
		});
		return;
	}
	if (command === "observer") {
		process.exitCode = await runObserverCommand(options.positionals ?? [], {
			client,
			color,
			json: options.json,
			project: options.workProject,
			paths: options.workPaths,
		});
		return;
	}
	if (command === "workflow") {
		process.exitCode = await runWorkflowCommand(options.prompt?.trim() ?? "", {
			client,
			color,
			json: options.json,
			...(options.limit ? { limit: options.limit } : {}),
		});
		return;
	}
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
	if (options.prompt) {
		// A slash-prefixed one-shot prompt is a command the caller expected to
		// execute, not prose to hand the kernel. Sending it verbatim delegates
		// the command text — plus any pasted terminal context — as a fresh
		// objective, which is how `tedix ask "/retry <id>"` minted a bogus work
		// item and stranded the real one. Resolve it or refuse; never send it.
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
	await runInteractive(ctx, options.conversationId, options);
}
