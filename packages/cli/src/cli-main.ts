import { runStatusWatch } from "./status-watch";
import { migrateExternalAgentStore } from "./external-agent-store";
import { runAttentionCommand } from "./attention";
import { runCapabilitiesCommand } from "./capabilities";
import { exportMemoryBundle, readMemory, readMemoryRevisions } from "./memory";
import { runMemoryExpertise } from "./memory-expertise";
import { runMachinesCommand } from "./machines";
import { runAppsCommand } from "./apps-stats";
import { runMembersCommand } from "./members";
import { runProvidersCommand } from "./providers";
import { runRulesCommand } from "./rules";
import { runProviderEventsCommand } from "./provider-events";
import { parseEventWebhook, runEventWebhook } from "./events";
import { runRolesCommand } from "./roles";
import { runDecideCommand } from "./decide";
import {
	recordSessionScope,
	scopeFromWorkResult,
	scopeSession,
} from "./session-scope";
import { decodeJwtPayload } from "./jwt-payload";

import { runWhoCommand } from "./who";
import {
	discoverLocalChats,
	readPendingEvents,
	reconcileCapture,
	renderCaptureCheck,
} from "./capture-check";
import { readFileSync } from "node:fs";
import { ListAgentSessionEventsResultSchema } from "@tedix/api-contract/schemas/agent-session-requests";
import { LOCAL_TEDIX_MCP_URL, parseOptions } from "./options";
import {
	type AvailableWorkspace,
	listAvailableWorkspaces,
	readConnectSelection,
} from "./account";
import { isInheritedConnectSignIn } from "./oauth-tenant";
import { selectWorkspaceInBrowser } from "./browser-workspace-selection";
import {
	printAuthStatus,
	renewStoredLogin,
	requireExplicitTedixLoginTenant,
	resolveAuth,
	resolveLoginWorkspaceName,
	resolveStoredLoginAuth,
	workspaceNameFromGateway,
	workspaceNameFromOrg,
} from "./auth-resolve";
import {
	codeDiscoveryErrorMessage,
	codeOutputValue,
	innerFailureMessage,
	formatCodeValue,
	resolveCodeResult,
} from "./code-result";
import { findCommand, reportSendResult } from "./commands";
import {
	commandMap,
	exitCodeHelp,
	findTopLevelCommand,
	machineHelp,
	rootHelp,
	topLevelHelp,
} from "./command-registry";
import {
	clearAllCredentials,
	DEFAULT_WORKSPACE,
	listWorkspaces,
	readWorkspaceCredentials,
	setCurrentWorkspace,
	type WorkspaceCredential,
	writeWorkspaceCredentials,
} from "./credential-store";
import {
	checkpointExternalAgentKnowledge,
	externalAgentNamesOrganization,
	externalAgentStatus,
	finishExternalAgentSession,
	listStaleExternalAgentKnowledgeSessions,
	renameExternalAgentPrincipal,
} from "./external-agent";
import {
	enrollExternalAgentPrincipal,
	externalAgentEnrollmentStatus,
	startExternalAgentSession,
} from "./external-agent-session-start";
import { runFlowCommand } from "./flow";
import { logoutMessage, logoutWorkspace } from "./oauth-revoke";
import { parseMcpCallRequest, runMcpCall } from "./mcp-call";
import { runPoppyCommand } from "./poppy";
import {
	channelUsage,
	parseChannelFilters,
	planSubscriptions,
	runCodexEventChannel,
	runEventChannel,
} from "./event-channel";
import { errorText, resolveColorMode } from "./format";
import { fileDiscoveryCache } from "./discovery-cache";
import { fileNativeBootstrapCache } from "./native-bootstrap-cache";
import { DEFAULT_TEDIX_MCP_URL, TedixHomeClient } from "./home-client";
import { runLocalInstallation } from "./local-installation";
import { resetTerminalModes } from "./interrupt";
import {
	beginSdkOAuthLogin,
	openBrowser,
	TEDIX_OAUTH_CLIENT_ID,
	WorkspaceOAuthProvider,
} from "./oauth-provider";
import {
	requireHumanLogin,
	issuedOAuthScopes,
	TEDIX_CONNECT_MCP_URL,
	isMultiOrganizationMcpUrl,
	isTedixHostedMcpUrl,
} from "./oauth-scope-selection";
import {
	handOffRenewal,
	RENEWAL_HANDOFF_ENV,
	RENEWAL_REJECTED_TOKEN_ENV,
} from "./stored-session-renewal";
import { CLI_VERSION, looksLikeUuid, type CliOptions } from "./shared";
import { runSkillCommand } from "./skill";
import { parseOutputShow, showOutput } from "./output-show";
import { buildStatusReport, renderStatusReport } from "./status";
import { callConfiguredNativeTool } from "./work-native";
import { ListWorkCliProjectionResultSchema } from "@tedix/api-contract/schemas/work-cli-projections";
import {
	readAvailableDutyStatuses,
	type SupervisorDutyStatus,
} from "./supervise-duty-status";
import { resolveThreadOrganizationId } from "./thread-organization";
import { runTediCommand, runTedisCommand } from "./tedi";
import {
	listThreads,
	removeThread,
	renameThread,
	resolveThread,
	setThread,
} from "./thread-store";
import { buildContext, buildOps } from "./turn";
import { reloadSupervisorAfterUpdate } from "./supervise-launch-agent";
import { runRollbackCommand, runUpdateCommand } from "./update";
import { runWork } from "./work";
import { createFileWorkAttemptStore } from "./work-attempt-store";
import {
	organizationScopedAttemptStore,
	resolveCliTarget,
	resolveCliSelectors,
	selectedCliOrganizations,
} from "./organization-target";
import { runWorkflowCommand } from "./workflow";
import { runFactoryCommand } from "./factory";
import { runAuditCommand } from "./audit";
import { runResidencyCommand } from "./residency";
import { runGrowthCommand } from "./growth";
import { runHarnessCommand } from "./harness";
import { runOrgUsageCommand } from "./org-usage";
import { runModelsCommand } from "./models";
import { runConnectionsCommand } from "./connections";
import {
	listWorkspaceOutputs,
	outputUsage,
	parseOutputListRequest,
} from "./output";
import { runObserverCommand } from "./repository-observer";
import { resolvePublicCliWorkspace } from "./workspace-resolver";

import {
	LOCAL_COMMANDS,
	parseSlashPrompt,
	rejectUnsupportedJson,
	runDirectCode,
	slashCommandError,
} from "./index";

/** Read the exact `--org <tenant>` supplied to `tedix login`. */
function readOrgFlag(argv: string[]): string | undefined {
	const i = argv.indexOf("--org");
	const v = i >= 0 ? argv[i + 1] : undefined;
	return v && !v.startsWith("-") ? v : undefined;
}

/**
 * Resolve the JS source for `tedix code`: the positional argument, else piped
 * stdin (so `tedix code < script.js` works). Empty when neither is present.
 */
function readCodeSource(options: CliOptions): string {
	const inline = options.prompt?.trim();
	if (inline) return inline;
	if (!process.stdin.isTTY) {
		try {
			return readFileSync(0, "utf8").trim();
		} catch {
			return "";
		}
	}
	return "";
}

export async function main() {
	const { command, options } = parseOptions(process.argv.slice(2));
	// P4 BONUS: reset terminal modes on startup and on exit so a crash never
	// leaves the parent shell with mouse-tracking / bracketed-paste / alt-screen
	// escape garbage. Only write to stdout if it's a real TTY.
	if (process.stdout.isTTY && !options.json && command !== "output") {
		const write = process.stdout.write.bind(process.stdout);
		resetTerminalModes(write);
		process.on("exit", () => resetTerminalModes(write));
	}

	const supervisorActivity =
		findTopLevelCommand(command)?.name === "host-agent" &&
		options.positionals?.[0] === "activity";
	// Agent identities are kept per organization, and the store reads the
	// target from the environment, so the flag wins over an inherited value.
	if (options.organization)
		process.env.TEDIX_ORGANIZATION = options.organization;
	if (await rejectUnsupportedJson(command, options.json)) return;
	if (options.version) {
		console.log(options.json ? JSON.stringify(CLI_VERSION) : CLI_VERSION);
		return;
	}
	if (options.help) {
		console.log(
			options.json
				? JSON.stringify(
						machineHelp(options.commandExplicit ? command : undefined),
					)
				: options.commandExplicit
					? topLevelHelp(command, options.positionals?.[0])
					: rootHelp(),
		);
		return;
	}
	if (command === "help") {
		const topic = options.prompt?.trim();
		if (options.json) {
			console.log(JSON.stringify(machineHelp(topic || undefined)));
			return;
		}
		if (topic === "exit-codes") {
			console.log(exitCodeHelp());
			return;
		}
		if (topic) {
			const commandSpec = findTopLevelCommand(topic);
			if (!commandSpec && !findCommand(topic)) {
				throw new Error(
					`Unknown help topic "${topic}". Run \`tedix help --all\` for the command map.`,
				);
			}
			console.log(topLevelHelp(topic));
			return;
		}
		console.log(commandMap());
		return;
	}
	if (command === "completion") {
		// Local and static: runs before any login or gateway work.
		const { completionScript } = await import("./completion");
		process.stdout.write(completionScript(options.prompt?.trim() ?? ""));
		return;
	}
	if (LOCAL_COMMANDS.includes(command) && !supervisorActivity)
		throw new Error(
			`Put local options after the command: tedix ${command} --help`,
		);
	const spec = findCommand(command);
	if (!spec && !findTopLevelCommand(command)) {
		throw new Error(
			`Unknown command "${command}". Run \`tedix help --all\` for the command map.`,
		);
	}
	// Validate before any login work so a usage error never touches credentials.
	if (supervisorActivity && options.positionals?.length !== 1)
		throw new Error("Usage: tedix host-agent activity [--json]");
	const outputVerb =
		command === "output" ? options.positionals?.[0] : undefined;
	if (command === "output" && outputVerb !== "list" && outputVerb !== "show")
		throw new Error(outputUsage());
	const outputListRequest =
		outputVerb === "list" ? parseOutputListRequest(options) : undefined;
	const outputRequest =
		outputVerb === "show" ? parseOutputShow(options) : undefined;
	const eventWebhook =
		command === "events" && options.positionals?.[0] === "webhook"
			? parseEventWebhook(options.positionals, options.webhookEvents)
			: undefined;
	const mcpRequest =
		command === "mcp"
			? parseMcpCallRequest({
					prompt: options.prompt,
					params: options.flowParams,
					headers: options.mcpHeader,
				})
			: undefined;
	if (command === "doctor") {
		if (options.prompt?.trim()) throw new Error("Usage: tedix doctor [--json]");
		const { runDoctor } = await import("./doctor");
		process.exitCode = await runDoctor(options);
		return;
	}
	if (command === "open") {
		// Local: builds the page address and opens it; no login or gateway call.
		const { runOpen } = await import("./open");
		process.exitCode = runOpen(options.positionals ?? [], options);
		return;
	}
	if (command === "update") {
		process.exitCode = await runUpdateCommand(
			{
				check: options.updateCheck ?? false,
				force: options.updateForce ?? false,
				json: options.json,
				version: options.prompt?.trim() || undefined,
			},
			{ reloadService: reloadSupervisorAfterUpdate },
		);
		return;
	}
	if (command === "rollback") {
		if (options.prompt?.trim()) {
			throw new Error(
				"rollback does not accept a version; use `tedix update <version> --force` for an exact downgrade",
			);
		}
		process.exitCode = await runRollbackCommand(
			{ json: options.json },
			{ reloadService: reloadSupervisorAfterUpdate },
		);
		return;
	}
	// `poppy` needs no Tedix login: it signs requests with a local agent key and
	// calls the target company's own endpoints.
	if (command === "poppy") {
		process.exitCode = await runPoppyCommand({
			json: options.json,
			positionals: options.positionals ?? [],
			poppy: options.poppy ?? {},
		});
		return;
	}
	// `auth`, `agent`, `logout`, `login`, `workspaces`, and `use` run BEFORE resolveAuth:
	// logout removes stored credentials; login OBTAINS auth via the Descope OAuth
	// browser flow; auth status / workspaces inspect local state without printing
	// secrets; use switches the current workspace.
	if (command === "auth") {
		// Internal: the detached renewer started by renewStoredSession.
		if (options.prompt?.trim() === "renew") {
			if (process.env[RENEWAL_HANDOFF_ENV]) {
				handOffRenewal(resolveCliSelectors(options).workspace);
				return;
			}
			process.stdout.write(
				`${await renewStoredLogin(resolveCliSelectors(options).workspace, process.env[RENEWAL_REJECTED_TOKEN_ENV])}\n`,
			);
			return;
		}
		const [authCommand, ...authArgs] = (options.prompt ?? "")
			.trim()
			.split(/\s+/);
		if (authCommand === "app-sign-in") {
			const { appSignIn } = await import("./app-sign-in");
			process.stdout.write(
				`${await appSignIn(resolveCliSelectors(options).workspace, authArgs)}\n`,
			);
			return;
		}
		if ((options.prompt ?? "status").trim() !== "status") {
			throw new Error(
				`Unknown auth command "${options.prompt}". Usage: tedix auth status`,
			);
		}
		await printAuthStatus(options);
		return;
	}
	if (command === "agent") {
		const [subcommand = "status", ...agentArgs] = (options.prompt ?? "status")
			.trim()
			.split(/\s+/);
		const { workspace, organization } = resolveCliSelectors(options);
		if (subcommand === "migrate-store") {
			const result = migrateExternalAgentStore();
			console.log(JSON.stringify(result, null, options.json ? 2 : undefined));
			return;
		}
		if (subcommand === "status") {
			const status = externalAgentStatus(workspace, organization);
			if (options.json) console.log(JSON.stringify(status, null, 2));
			else if (status.configured !== true) {
				console.log(
					`No external-agent principal is configured for workspace "${workspace}".`,
				);
			} else {
				console.log(`External agent: ${status.key} (${status.principalId})`);
				console.log(`  workspace: ${workspace}`);
				console.log(`  gateway: ${status.mcpUrl}`);
				console.log(
					`  current session: ${status.currentSession ? "started" : "not started"}`,
				);
				console.log(`  stored sessions: ${status.sessionCount}`);
				console.log("  credential: stored (redacted)");
			}
			return;
		}
		if (subcommand === "enroll") {
			const enrollment = externalAgentEnrollmentStatus(
				workspace,
				organization,
				options.agentHarness,
			);
			const resumeEnrollmentOnly =
				process.env.TEDIX_CLI_COMPONENT === "dispatcher";
			const ownerNeeded =
				!enrollment.configured ||
				Boolean(organization && !enrollment.namesOrganization);
			const { auth, loginError } = ownerNeeded
				? await resolveStoredLoginAuth(workspace)
				: { auth: null, loginError: undefined };
			const oauthTokens = await auth?.oauthProvider?.tokens();
			const bearer =
				auth?.headers.Authorization?.replace(/^Bearer /, "") ??
				oauthTokens?.access_token;
			const workspaceCredential = ownerNeeded
				? (readWorkspaceCredentials(workspace) ?? undefined)
				: undefined;
			if (ownerNeeded && (!bearer || !workspaceCredential)) {
				throw new Error(
					loginError ??
						`A signed-in owner is required to enroll the external-agent principal. Run \`tedix login --workspace ${workspace}\`.`,
				);
			}
			const enrolled = await enrollExternalAgentPrincipal({
				workspace,
				organization,
				workspaceCredential,
				mcpUrl: workspaceCredential?.mcpUrl ?? options.url,
				oauthBearer: bearer,
				agentKey: options.agentKey,
				displayName: options.agentDisplayName,
				harness: options.agentHarness,
				scopes: options.agentScopes,
				resumeEnrollmentOnly,
			});
			const result = {
				workspace,
				slot: enrolled.slot,
				principalId: enrolled.profile.principalId,
				key: enrolled.profile.key,
				displayName: enrolled.profile.displayName,
				organizationId: enrolled.profile.organizationId,
				mcpUrl: enrolled.profile.mcpUrl,
				scopes: enrolled.profile.scopes,
				credentialStored: true,
				session: null,
				alreadyEnrolled: enrolled.existingProfile,
			};
			if (options.json) console.log(JSON.stringify(result, null, 2));
			else {
				console.log(
					`${enrolled.existingProfile ? "External-agent principal already enrolled" : "Enrolled external-agent principal"} ${enrolled.profile.key} for workspace "${workspace}".`,
				);
				console.log(`  organization: ${enrolled.profile.organizationId}`);
				console.log(`  Agent sessions started later reuse this principal.`);
			}
			return;
		}
		if (subcommand === "start") {
			const status = externalAgentStatus(
				workspace,
				organization,
				options.agentHarness,
			);
			const configured = status.configured === true;
			const ownerNeeded =
				!configured ||
				Boolean(
					organization &&
					!externalAgentNamesOrganization(workspace, organization),
				);
			const { auth, loginError } = ownerNeeded
				? await resolveStoredLoginAuth(workspace)
				: { auth: null, loginError: undefined };
			const oauthTokens = await auth?.oauthProvider?.tokens();
			const bearer =
				auth?.headers.Authorization?.replace(/^Bearer /, "") ??
				oauthTokens?.access_token;
			const workspaceCredential = ownerNeeded
				? (readWorkspaceCredentials(workspace) ?? undefined)
				: undefined;
			if (!configured && (!bearer || !workspaceCredential)) {
				throw new Error(
					loginError ??
						`A signed-in owner is required to bootstrap external-agent identity. Run \`tedix login --workspace ${workspace}\`.`,
				);
			}
			const started = await startExternalAgentSession({
				workspace,
				workspaceCredential,
				organization,
				mcpUrl: workspaceCredential?.mcpUrl ?? options.url,
				oauthBearer: bearer,
				agentKey: options.agentKey,
				displayName: options.agentDisplayName,
				harness: options.agentHarness,
				harnessVersion: options.agentHarnessVersion,
				modelProvider: options.agentModelProvider,
				modelId: options.agentModelId,
				modelVersion: options.agentModelVersion,
				scopes: options.agentScopes,
			});
			const result = {
				workspace,
				principalId: started.profile.principalId,
				principalKey: started.profile.key,
				session: started.session,
				mcpUrl: started.profile.mcpUrl,
				scopes: started.profile.scopes,
				credentialStored: true,
				activation: `TEDIX_EXTERNAL_AGENT=${started.profile.key}`,
			};
			if (options.json) console.log(JSON.stringify(result, null, 2));
			else {
				console.log(
					`Started external Agent-Session ${started.session.externalSessionKey} for ${started.profile.key}.`,
				);
				// Surface the granted scopes so the operator can see the privilege
				// level (least-privilege visibility). Pass --agent-scopes to change it.
				console.log(
					`  Granted scopes: ${started.profile.scopes.join(", ")}${options.agentScopes ? "" : " (default; override with --agent-scopes)"}`,
				);
				console.log(
					`  Activate it for subsequent calls: export TEDIX_EXTERNAL_AGENT=${started.profile.key}\n  (An agent shell that does not keep exports needs TEDIX_EXTERNAL_AGENT=${started.profile.key} before each \`tedix work\` command.)`,
				);
				console.log(
					started.profile.aihClient
						? "  Agent identity (M2M client) saved with mode 0600 (secret redacted); no API key was created."
						: "  Dedicated credential saved with mode 0600 (secret redacted).",
				);
			}
			return;
		}
		if (subcommand === "checkpoint") {
			const workItemId = agentArgs[0];
			if (!workItemId || !looksLikeUuid(workItemId)) {
				throw new Error(
					"Usage: tedix agent checkpoint <work-item-uuid> --note <summary> --idempotency-key <key> [--evidence <ref,ref>] [--artifact-ref <ref>]",
				);
			}
			if (!options.workNote?.trim() || !options.idempotencyKey?.trim()) {
				throw new Error(
					"agent checkpoint requires --note <summary> and --idempotency-key <key>.",
				);
			}
			const checkpoint = await checkpointExternalAgentKnowledge({
				workspace,
				workItemId,
				summary: options.workNote.trim(),
				idempotencyKey: options.idempotencyKey.trim(),
				evidenceRefs:
					options.workEvidence
						?.split(",")
						.map((value) => value.trim())
						.filter(Boolean) ?? [],
				artifactRef: options.agentArtifactRef,
			});
			if (options.json) console.log(JSON.stringify(checkpoint, null, 2));
			else
				console.log(
					`Recorded knowledge checkpoint for Work Item ${workItemId}.`,
				);
			return;
		}
		if (subcommand === "finish") {
			const workItemId = agentArgs[0];
			if (workItemId && !looksLikeUuid(workItemId)) {
				throw new Error("agent finish Work Item must be a UUID when provided.");
			}
			if (options.agentNoHandoffReason && options.agentZeroWorkReason) {
				throw new Error(
					"agent finish accepts either --no-handoff-reason or --zero-work-reason, not both.",
				);
			}
			if (options.agentNoHandoffReason && !workItemId) {
				throw new Error(
					"Explicit no-handoff finish requires a Work Item UUID.",
				);
			}
			if (options.agentZeroWorkReason && workItemId) {
				throw new Error(
					"Zero-work finish must not name a Work Item; use --no-handoff-reason for governed work.",
				);
			}
			const ended = await finishExternalAgentSession({
				workspace,
				workItemId,
				idempotencyKey: options.idempotencyKey,
				noHandoffReason: options.agentNoHandoffReason,
				zeroWorkReason: options.agentZeroWorkReason,
			});
			if (options.json)
				console.log(JSON.stringify({ finished: true, session: ended }));
			else
				console.log(
					`Finished external Agent-Session ${ended.externalSessionKey}; knowledge disposition is durable.`,
				);
			return;
		}
		if (subcommand === "rename") {
			const { auth, loginError } = await resolveStoredLoginAuth(workspace);
			const oauthTokens = await auth?.oauthProvider?.tokens();
			const bearer =
				auth?.headers.Authorization?.replace(/^Bearer /, "") ??
				oauthTokens?.access_token;
			if (!bearer) {
				throw new Error(
					loginError ??
						"agent rename requires a signed-in owner/admin workspace.",
				);
			}
			const renamed = await renameExternalAgentPrincipal({
				workspace,
				oauthBearer: bearer,
				mcpUrl: readWorkspaceCredentials(workspace)?.mcpUrl,
				organization,
				displayName: options.agentDisplayName,
			});
			if (options.json) console.log(JSON.stringify(renamed, null, 2));
			else
				console.log(
					`Renamed external-agent principal ${renamed.key}: "${renamed.previous}" -> "${renamed.displayName}". The key is unchanged.`,
				);
			return;
		}
		if (subcommand === "reconcile") {
			const { auth, loginError } = await resolveStoredLoginAuth(workspace);
			const oauthTokens = await auth?.oauthProvider?.tokens();
			const bearer =
				auth?.headers.Authorization?.replace(/^Bearer /, "") ??
				oauthTokens?.access_token;
			if (!bearer) {
				throw new Error(
					loginError ??
						"agent reconcile requires a signed-in owner/admin workspace.",
				);
			}
			const staleBefore =
				options.agentStaleBefore ??
				new Date(Date.now() - 24 * 60 * 60 * 1_000).toISOString();
			const sessions = await listStaleExternalAgentKnowledgeSessions({
				workspace,
				oauthBearer: bearer,
				staleBefore,
				limit: options.limit,
			});
			if (options.json) console.log(JSON.stringify(sessions, null, 2));
			else if (sessions.length === 0) {
				console.log(
					`No unresolved stale Agent-Sessions before ${staleBefore}.`,
				);
			} else {
				console.log(
					`${sessions.length} unresolved stale Agent-Session(s) before ${staleBefore}:`,
				);
				for (const session of sessions) {
					console.log(
						`  ${String(session.externalSessionKey)}  last seen ${String(session.lastSeenAt)}`,
					);
				}
			}
			return;
		}
		throw new Error(
			`Unknown agent command "${subcommand}". Usage: tedix agent enroll|start|status|migrate-store|rename|checkpoint|finish|reconcile|end`,
		);
	}
	if (command === "workspaces") {
		const list = listWorkspaces();
		if (options.json) {
			console.log(JSON.stringify(list, null, 2));
			return;
		}
		if (list.length === 0) {
			console.log(
				"No workspaces yet. Run `tedix login --workspace <name> --url <gateway-mcp-url>`.",
			);
			return;
		}
		for (const w of list) {
			const mark = w.current ? "*" : " ";
			const exp = w.accessTokenExpiresAtSeconds
				? new Date(w.accessTokenExpiresAtSeconds * 1000).toISOString()
				: "";
			console.log(
				`${mark} ${w.name}\t${w.mcpUrl ?? ""}\t${w.loginId || "(unknown)"}${exp ? `\t${exp}` : ""}`,
			);
		}
		return;
	}
	if (command === "use") {
		const name = options.prompt?.trim();
		if (!name) throw new Error("Usage: tedix use <workspace>");
		try {
			setCurrentWorkspace(name);
		} catch {
			const names = listWorkspaces().map((w) => w.name);
			throw new Error(
				`No stored workspace "${name}". Available: ${names.length ? names.join(", ") : "(none)"}. Log in with \`tedix login --workspace ${name} --url <gateway-mcp-url>\`.`,
			);
		}
		console.log(`Now using workspace "${name}".`);
		return;
	}
	if (command === "orgs") {
		// Any tenant gateway login can enumerate this user's own D1 memberships;
		// first-run users never need a platform-wide operator grant.
		const { workspace: ws } = resolveCliSelectors(options, {
			fallbackWorkspace: "",
		});
		if (!ws) {
			throw new Error(
				"A stored organization login is required. Run `tedix login` first.",
			);
		}
		const { auth } = await resolveStoredLoginAuth(ws);
		if (!auth) {
			throw new Error(
				`No stored login for workspace "${ws}". Run \`tedix login\` first.`,
			);
		}
		let available: AvailableWorkspace[];
		const stored = readWorkspaceCredentials(ws);
		const accountClient = new TedixHomeClient({
			headers: {
				...auth.headers,
				...resolveCliTarget({
					url: stored?.mcpUrl ?? options.url,
					command: "code",
					organization: options.organization,
					workspace: ws,
					accessToken:
						(await auth.oauthProvider?.tokens())?.access_token ??
						auth.headers.Authorization?.replace(/^Bearer\s+/i, ""),
				}).headers,
			},
			oauthProvider: auth.oauthProvider,
			url: stored?.mcpUrl ?? options.url,
		});
		try {
			available = await listAvailableWorkspaces({ client: accountClient });
		} catch (error) {
			throw new Error(`Could not list your orgs: ${errorText(error)}`);
		} finally {
			await accountClient.close();
		}
		const orgsToken =
			(await auth.oauthProvider?.tokens())?.access_token ??
			auth.headers.Authorization?.replace(/^Bearer\s+/i, "") ??
			"";
		const claims = decodeJwtPayload(orgsToken);
		const selected = selectedCliOrganizations(orgsToken);
		const approved = (o: AvailableWorkspace) =>
			(!isMultiOrganizationMcpUrl(stored?.mcpUrl ?? options.url) &&
				claims?.dct === o.descopeTenantId) ||
			selected.includes(o.org) ||
			(o.descopeTenantId !== null && selected.includes(o.descopeTenantId));
		const loggedInAs = (o: AvailableWorkspace): string | null =>
			approved(o) ? ws : null;
		if (options.json) {
			console.log(
				JSON.stringify(
					available.map((o) => ({
						...o,
						approved: approved(o),
						loggedInAs: loggedInAs(o),
					})),
					null,
					2,
				),
			);
			return;
		}
		if (available.length === 0) {
			console.log("You are not a member of any organizations.");
			return;
		}
		console.log("Organizations you belong to:");
		for (const o of available) {
			const have = loggedInAs(o);
			if (have) {
				console.log(`  ✓ ${o.slug}\t${o.name} (approved in "${have}")`);
			} else if (o.gatewayUrl) {
				console.log(
					`    ${o.slug}\t${o.name} (not approved; run tedix login to review access)`,
				);
			} else {
				console.log(`    ${o.slug}\t${o.name} (no MCP gateway provisioned)`);
			}
		}
		return;
	}
	if (command === "logout") {
		if (options.all) {
			for (const { name } of listWorkspaces()) {
				const outcome = await logoutWorkspace(name);
				(outcome === "failed" || outcome === "unsupported"
					? console.error
					: console.log)(logoutMessage(name, outcome));
			}
			clearAllCredentials();
			console.log("Logged out of all workspaces — credentials cleared.");
			return;
		}
		const { workspace } = resolveCliSelectors(options, {
			fallbackWorkspace: "",
		});
		if (!workspace) {
			console.log("No stored login to clear.");
			return;
		}
		const outcome = await logoutWorkspace(workspace);
		(outcome === "failed" || outcome === "unsupported"
			? console.error
			: console.log)(logoutMessage(workspace, outcome));
		return;
	}
	if (command === "login") {
		requireHumanLogin();
		const reconnect =
			process.env.TEDIX_DESKTOP_APP === "1" &&
			process.env.TEDIX_DESKTOP_RECONNECT === "1";
		const previous =
			reconnect && options.workspace
				? readWorkspaceCredentials(options.workspace)
				: null;
		if (reconnect) {
			if (!previous?.mcpUrl)
				throw new Error("This Mac no longer has that saved sign-in.");
			options.url = previous.mcpUrl;
			options.urlExplicit = true;
		}
		const tenant =
			reconnect && isMultiOrganizationMcpUrl(options.url)
				? undefined
				: (previous?.org ?? readOrgFlag(process.argv));
		// Ordinary first-run login goes directly to the organization's own OAuth
		// resource. No platform-wide operator grant is required first.
		let orgSlugArg = options.prompt?.trim();
		const multiOrganizationLogin =
			(reconnect || process.env.TEDIX_DESKTOP_APP !== "1") &&
			!tenant &&
			!orgSlugArg &&
			(!options.urlExplicit || isMultiOrganizationMcpUrl(options.url));
		if (multiOrganizationLogin) {
			if (!reconnect) options.url = TEDIX_CONNECT_MCP_URL;
			options.urlExplicit = true;
			console.error(
				"Opening Tedix Connect to choose permissions and organizations…",
			);
		}
		let selectedOrganizations: Array<{ organization: string; tenant: string }> =
			[];
		let selectedScopes: string[] | undefined;
		let continueLoginInBrowser:
			| ((authorizationUrl: string) => void)
			| undefined;
		if (!tenant && !options.urlExplicit) {
			console.error(
				orgSlugArg
					? `Opening Tedix OS to authorize organization "${orgSlugArg}"…`
					: "Opening Tedix OS to choose an organization…",
			);
			const selection = await selectWorkspaceInBrowser({
				openBrowser,
				...(orgSlugArg ? { organization: orgSlugArg } : {}),
			});
			orgSlugArg = selection.organization;
			selectedOrganizations = selection.organizations;
			selectedScopes = selection.scopes;
			continueLoginInBrowser = selection.continueInBrowser;
		}
		const requestedWorkspace = options.workspace;
		const targets = selectedOrganizations.length
			? selectedOrganizations
			: [{ organization: orgSlugArg ?? "", tenant: tenant ?? "" }];
		for (const [index, target] of targets.entries()) {
			if (selectedOrganizations.length) {
				console.error(
					`Resolving the gateway for organization "${target.organization}"…`,
				);
				const match = await resolvePublicCliWorkspace({
					slug: target.organization,
				});
				options.url = match.gatewayUrl;
				options.urlExplicit = true;
				options.workspace = requestedWorkspace
					? index === 0
						? requestedWorkspace
						: `${requestedWorkspace}-${match.slug}`
					: match.slug;
			}
			const selectedTenant = target.tenant || undefined;
			const authorizationInExistingTab =
				index === 0 ? continueLoginInBrowser : undefined;
			const selectedProfile = multiOrganizationLogin
				? (options.oauthScopeProfile ?? "read")
				: selectedScopes
					? selectedScopes.includes("platform:admin")
						? "platform-admin"
						: selectedScopes.some((scope) => scope.endsWith(".admin"))
							? "admin"
							: selectedScopes.some(
										(scope) =>
											scope.endsWith(".write") ||
											scope === "connections.execute",
								  )
								? "member"
								: "read"
					: options.oauthScopeProfile;
			const isDefaultGateway =
				options.url === DEFAULT_TEDIX_MCP_URL ||
				options.url === LOCAL_TEDIX_MCP_URL;
			const tedixHosted = isTedixHostedMcpUrl(options.url);
			const expectedTenant = tenant ?? selectedTenant;
			if (!multiOrganizationLogin)
				requireExplicitTedixLoginTenant({
					isTedixHosted: tedixHosted,
					urlExplicit: Boolean(options.urlExplicit),
					expectedTenant,
				});
			// Provisional label for the OAuth/discovery step only. The FINAL slot name
			// is derived from the token below (`resolveLoginWorkspaceName`), so we
			// never persist a slot literally named "default": the tenant a bare login
			// resolves to isn't known until the operator finishes the Descope consent.
			const provisionalWorkspace =
				options.workspace?.trim() ||
				(!isDefaultGateway
					? workspaceNameFromGateway(options.url)
					: tenant
						? workspaceNameFromOrg(tenant)
						: DEFAULT_WORKSPACE);
			const provider = new WorkspaceOAuthProvider({
				loadStored: false,
				scopeProfile:
					!multiOrganizationLogin && previous?.oauthScopeProfile
						? previous.oauthScopeProfile
						: selectedProfile,
				offerConsentChoices:
					multiOrganizationLogin &&
					!options.oauthScopeProfile &&
					!selectedScopes,
				...(selectedScopes ? { requestedScopes: selectedScopes } : {}),
				mcpUrl: options.url,
				workspace: provisionalWorkspace,
				...(expectedTenant ? { tenant: expectedTenant } : {}),
				...(authorizationInExistingTab
					? { openAuthorization: authorizationInExistingTab }
					: {}),
				...(tedixHosted
					? {
							staticClientId:
								process.env.TEDIX_OAUTH_CLIENT_ID ?? TEDIX_OAUTH_CLIENT_ID,
						}
					: {}),
			});
			console.error(
				authorizationInExistingTab
					? "Continuing authorization in the same browser tab…"
					: "Opening your browser to sign in to Tedix…",
			);
			let credential!: WorkspaceCredential;
			let tokenTenant: string | undefined;
			let workspace = provisionalWorkspace;
			try {
				await beginSdkOAuthLogin(provider, options.url, {
					commit: async (validatedCredential) => {
						const accessToken = validatedCredential.oauthTokens?.access_token;
						const claims = decodeJwtPayload(accessToken ?? "");
						if (multiOrganizationLogin && isInheritedConnectSignIn(claims)) {
							// Descope skipped the consent screen, so the token names no
							// organizations. Save the ones Connect reports for this sign-in;
							// mutate in place so the provider keeps them too.
							const selectionClient = new TedixHomeClient({
								url: options.url,
								headers: { Authorization: `Bearer ${accessToken}` },
							});
							try {
								validatedCredential.connectSelection = {
									consentId: claims?.dci as string,
									subject: claims?.sub as string,
									organizations: await readConnectSelection({
										client: selectionClient,
									}),
								};
							} catch (error) {
								throw new Error(
									`Tedix Connect did not accept this sign-in, which skipped choosing organizations. Credentials were not saved. (${errorText(error)})`,
								);
							} finally {
								await selectionClient.close();
							}
						}
						credential = validatedCredential;
						tokenTenant = credential.org;
						// Name the slot from the login's ACTUAL tenant (the token's `dct`), not
						// from a pre-consent guess. Every login lands in a slot named for its own
						// tenant, so two tenants can never collide in one "default" slot — the root
						// of the wrong-tenant-in-default footgun. Explicit --workspace still wins.
						workspace = resolveLoginWorkspaceName({
							explicit: options.workspace,
							gatewayUrl: options.url,
							isDefaultGateway,
							tokenTenant,
						});
						// Two different identities can derive the same name (e.g. every
						// `personal_*` org → "personal"). Warn before a blind upsert discards a
						// prior, different grant.
						const existing = readWorkspaceCredentials(workspace);
						if (
							reconnect &&
							(!existing ||
								existing.loginId !== previous?.loginId ||
								existing.mcpUrl !== previous.mcpUrl)
						)
							throw new Error(
								"The saved sign-in changed. Open Tedix and try again.",
							);
						if (
							reconnect &&
							previous?.loginId &&
							previous.loginId !== credential.loginId
						)
							throw new Error(
								"Use the same Tedix account to sign in again on this Mac.",
							);
						if (
							existing &&
							tokenTenant &&
							existing.org &&
							existing.org !== tokenTenant
						) {
							console.error(
								`Warning: workspace "${workspace}" already holds a login for ${existing.org}; replacing it with ${tokenTenant}. Pass --workspace <name> to keep both.`,
							);
						}
						writeWorkspaceCredentials(
							workspace,
							{
								...credential,
								...(tokenTenant ? { org: tokenTenant } : {}),
							},
							undefined,
							reconnect ? (existing ?? undefined) : undefined,
						);
						setCurrentWorkspace(workspace);
					},
				});
			} catch (error) {
				if (targets.length > 1)
					console.error(
						`Authorization stopped at "${target.organization}". ${index} earlier ${index === 1 ? "organization was" : "organizations were"} saved; run \`tedix workspaces\` to inspect them.`,
					);
				throw error;
			}
			console.log(
				`Granted scopes: ${issuedOAuthScopes(credential)?.join(", ") ?? "(not reported by issuer)"}`,
			);
			if (multiOrganizationLogin) {
				const selected = selectedCliOrganizations(
					credential.oauthTokens?.access_token,
				);
				if (selected.length)
					console.log(`Selected organizations: ${selected.join(", ")}`);
			}
			// When the tenant has no friendly slug (an auto-generated Descope key), the
			// derived name is the raw key — usable but ugly; nudge toward --workspace.
			const rawKeyName =
				!options.workspace?.trim() && workspace === tokenTenant;
			console.log(
				`Logged in${credential.loginId ? ` as ${credential.loginId}` : ""} to workspace "${workspace}" (${credential.mcpUrl ?? options.url}). Credentials saved.${
					rawKeyName
						? `\nTip: this org has no friendly slug, so the workspace is named after its tenant id. Pass \`--workspace <name>\` next time for a nicer label.`
						: ""
				}`,
			);
		}
		if (targets.length > 1)
			console.log(
				`Authorized ${targets.length} organizations. Use \`tedix workspaces\` to switch between them.`,
			);
		return;
	}
	const selectors = resolveCliSelectors(options);
	const workspaceName = selectors.workspace;
	const auth = await resolveAuth(options, selectors);

	// `who` runs AFTER the credential and BEFORE any workspace or gateway call.
	// Both halves are deliberate. It needs an account because the point of
	// shipping it is to meet the person running it — but it must never need an
	// organization, because a new account has none, and this is the only command
	// with something true to say before one exists. It calls no gateway: the
	// answer comes from the git history already on the caller's disk.
	if (command === "who") {
		const hours = Number(options.whoHours);
		process.exitCode = await runWhoCommand({
			paths: (options.whoPaths ?? "")
				.split(",")
				.map((entry) => entry.trim())
				.filter(Boolean),
			// A nonsense window must not silently widen to everything.
			hours: Number.isFinite(hours) && hours > 0 ? hours : 24,
			json: options.json ?? false,
		});
		return;
	}
	// Couple the MCP target to the credential source: only retarget the URL to
	// the selected workspace's gateway when we ACTUALLY authenticated with THAT
	// workspace's stored login. Explicit env tokens stay on their configured
	// target, so leaving the URL as-is
	// for them prevents sending a Tedix-Unified credential to a workspace gateway
	// (the grant belongs to its saved resource, so the CLI must keep them aligned).
	if (!options.urlExplicit && auth.mcpUrl) {
		options.url = auth.mcpUrl;
	} else if (
		!options.urlExplicit &&
		auth.source === `stored-login:${workspaceName}`
	) {
		const ws = readWorkspaceCredentials(workspaceName);
		if (ws?.mcpUrl) options.url = ws.mcpUrl;
	} else if (
		options.workspace?.trim() &&
		auth.source !== `stored-login:${workspaceName}` &&
		!auth.source.startsWith("external-agent:")
	) {
		// An explicit --workspace/TEDIX_WORKSPACE was requested but did not resolve
		// to that workspace's stored login (missing/expired grant, or an env
		// token took precedence). Surface the divergence.
		console.error(
			`Warning: workspace "${workspaceName}" has no active stored login; using ${auth.source} against ${options.url}. Run \`tedix login --workspace ${workspaceName} --url <gateway-mcp-url>\` to sign in.`,
		);
	}
	let client: TedixHomeClient | undefined;
	let cleanedUp = false;
	// Single teardown: close the shared connection and revoke an external-agent
	// session credential when applicable.
	const teardown = async (): Promise<void> => {
		if (cleanedUp) return;
		cleanedUp = true;
		await client?.close().catch(() => {});
		await auth.cleanup?.().catch((error) => {
			console.error(
				`Warning: failed to revoke external-agent MCP credential: ${errorText(error)}`,
			);
		});
	};
	const commandAbort = new AbortController();
	const onSignal = () => {
		commandAbort.abort(new DOMException("Command interrupted", "AbortError"));
		if (command === "work" && options.positionals?.[0] === "run") return;
		void teardown().finally(() => process.exit(130));
	};
	process.once("SIGINT", onSignal);
	process.once("SIGTERM", onSignal);
	try {
		// External-agent auth has already checked the exact organization against
		// its pinned profile before choosing the direct tenant gateway.
		const organizationContext = resolveCliTarget({
			url: options.url,
			command,
			organization: options.organization ?? auth.organization,
			workspace: workspaceName,
			externalAgent: auth.source.startsWith("external-agent:"),
			accessToken:
				(await auth.oauthProvider?.tokens())?.access_token ??
				auth.headers.Authorization?.replace(/^Bearer\s+/i, ""),
		});
		client = new TedixHomeClient({
			headers: { ...auth.headers, ...organizationContext.headers },
			credentialProvider: auth.credentialProvider,
			oauthProvider: auth.oauthProvider,
			url: options.url,
			discoveryCache: fileDiscoveryCache(),
		});
		options.organization = organizationContext.organization;
		const canRecordScope =
			Boolean(options.organization) ||
			!isMultiOrganizationMcpUrl(
				readWorkspaceCredentials(workspaceName)?.mcpUrl ?? options.url,
			);
		if (options.thread || command === "threads") {
			const threadOptions = {
				organizationId: await resolveThreadOrganizationId(client),
			};
			if (command === "threads") {
				const [verb = "list", ...args] = options.positionals ?? [];
				const usage = () => new Error(topLevelHelp("threads"));
				const nameArg = (value: string | undefined) => {
					const name = value?.trim();
					if (!name) throw usage();
					return name;
				};
				if (verb === "list") {
					if (args.length) throw usage();
					const threads = listThreads(threadOptions);
					if (options.json) console.log(JSON.stringify(threads, null, 2));
					else if (!threads.length)
						console.log(
							"No saved conversations in this organization. Use `tedix chat --thread <name>` to create one.",
						);
					else
						for (const t of threads)
							console.log(`  ${t.name}\t${t.conversationId}`);
				} else if (verb === "show") {
					if (args.length !== 1) throw usage();
					const name = nameArg(args[0]);
					const conversationId = resolveThread(name, threadOptions);
					if (!conversationId)
						throw new Error(`No saved conversation named "${name}".`);
					if (options.json)
						console.log(JSON.stringify({ name, conversationId }, null, 2));
					else console.log(conversationId);
				} else if (verb === "rm") {
					if (args.length !== 1) throw usage();
					const name = nameArg(args[0]);
					if (!removeThread(name, threadOptions))
						throw new Error(`No saved conversation named "${name}".`);
					if (options.json)
						console.log(JSON.stringify({ name, removed: true }, null, 2));
					else console.log(`Removed saved conversation "${name}".`);
				} else if (verb === "rename") {
					if (args.length !== 2) throw usage();
					const oldName = nameArg(args[0]);
					const newName = nameArg(args[1]);
					const result = renameThread(oldName, newName, {
						...threadOptions,
						force: options.updateForce,
					});
					if (result === "missing")
						throw new Error(`No saved conversation named "${oldName}".`);
					if (result === "exists")
						throw new Error(
							`A saved conversation named "${newName}" already exists. Use --force to replace it.`,
						);
					if (options.json)
						console.log(
							JSON.stringify({ name: newName, renamedFrom: oldName }, null, 2),
						);
					else
						console.log(
							`Renamed saved conversation "${oldName}" to "${newName}".`,
						);
				} else throw usage();
				return;
			}
			const name = options.thread!.trim();
			if (!name) throw new Error("--thread needs a conversation name.");
			options.conversationId =
				resolveThread(name, threadOptions) ??
				`home:cli:thread:${crypto.randomUUID()}`;
			setThread(name, options.conversationId, threadOptions);
		}
		const color = resolveColorMode({
			json: options.json,
			noColor: options.noColor,
		});
		const ops = buildOps(client, options, color);
		const ctx = buildContext(client, ops, options, color);
		if (command === "capture") {
			const [verb, rawDays, ...extra] = options.positionals ?? [];
			if (verb !== "check" || extra.length)
				throw new Error(topLevelHelp("capture"));
			const days = rawDays === undefined ? 7 : Number(rawDays);
			if (!Number.isInteger(days) || days < 1 || days > 31)
				throw new Error("Capture check days must be an integer from 1 to 31.");
			const limit = options.limit ?? 10;
			if (!Number.isInteger(limit) || limit < 1 || limit > 100)
				throw new Error(
					"Capture check --limit must be an integer from 1 to 100.",
				);
			const through = new Date();
			const since = new Date(through.getTime() - days * 86_400_000);
			const local = discoverLocalChats(process.env, since, limit);
			const captureClient = client;
			const stored = [];
			let cursor: unknown;
			do {
				const input = {
					since: since.toISOString(),
					until: through.toISOString(),
					limit: 100,
					...(cursor ? { cursor } : {}),
				};
				const normalized = await resolveCodeResult(
					(pageSource) => captureClient.runCode(pageSource),
					await captureClient.runCode(
						`async () => await work.list_agent_session_events(${JSON.stringify(input)})`,
					),
				);
				if (normalized.failures)
					throw new Error(innerFailureMessage(normalized.failures));
				const page = ListAgentSessionEventsResultSchema.parse(
					codeOutputValue(normalized, false),
				);
				stored.push(...page.data);
				cursor = page.nextCursor ?? undefined;
			} while (cursor);
			const pending = readPendingEvents(process.env, {
				workspace: workspaceName,
				...(options.organization ? { organization: options.organization } : {}),
			});
			console.log(
				renderCaptureCheck(
					{
						since: since.toISOString(),
						through: through.toISOString(),
						chats: reconcileCapture(local, stored, pending),
					},
					options.json,
				),
			);
			return;
		}
		if (command === "status") {
			const statusClient = client;
			const readStatus = async (): Promise<{
				text: string;
				failed: boolean;
			}> => {
				let duties: SupervisorDutyStatus[] = [];
				let dutyError: string | undefined;
				try {
					duties = readAvailableDutyStatuses(process.env);
				} catch (error) {
					dutyError = `Local runners: ${errorText(error)}`;
				}
				// Compact operator dashboard for the current conversation: in-flight
				// runs, pending approvals, recent delegations — one read instead of
				// stitching runs/messages/child-tree by hand.
				const [runSet, childTree, queue] = await Promise.allSettled([
					statusClient.readHomeRunSet({
						conversationId: options.conversationId,
						limit: options.limit ?? 20,
					}),
					statusClient.readChildRunTree({
						conversationId: options.conversationId,
					}),
					callConfiguredNativeTool(
						{
							client: statusClient,
							workspace: organizationContext.workspace,
							mcpUrl: options.url,
							bootstrapCache: fileNativeBootstrapCache(),
							nativeCacheScope: JSON.stringify([
								organizationContext.workspace,
								auth.source,
							]),
							signal: commandAbort.signal,
						},
						"work.list_work_item_cli_rows",
						{ view: "board", disposition: "accepted", limit: 10 },
					).then((value) => ListWorkCliProjectionResultSchema.parse(value)),
				]);
				const report = buildStatusReport({
					conversationId: options.conversationId,
					duties,
					workspace: workspaceName,
					organization: options.organization,
					runSet: runSet.status === "fulfilled" ? runSet.value : null,
					childTree:
						childTree.status === "fulfilled" ? childTree.value : undefined,
					errors: [
						dutyError ?? null,
						runSet.status === "rejected"
							? `Runs: ${errorText(runSet.reason)}`
							: null,
						childTree.status === "rejected"
							? `Delegations: ${errorText(childTree.reason)}`
							: null,
					].filter((v): v is string => v !== null),
				});
				if (queue.status === "fulfilled")
					report.workQueue = queue.value.data.map(
						({ id, title, priority }) => ({
							id,
							title,
							priority,
						}),
					);
				else
					report.errors = [
						...(report.errors ?? []),
						`Work queue: ${errorText(queue.reason)}`,
					];
				const failed = Boolean(report.errors?.length);
				if (failed && options.watchIntervalMs === undefined)
					process.exitCode = 2;
				return {
					text: renderStatusReport(report, { json: options.json }),
					failed,
				};
			};
			if (options.watchIntervalMs === undefined) {
				console.log((await readStatus()).text);
				return;
			}
			await runStatusWatch({
				read: readStatus,
				write: (text) => process.stdout.write(text),
				sleep: (ms, signal) =>
					new Promise<void>((resolve) => {
						const timer = setTimeout(resolve, ms);
						signal.addEventListener(
							"abort",
							() => {
								clearTimeout(timer);
								resolve();
							},
							{ once: true },
						);
					}),
				signal: commandAbort.signal,
				intervalMs: options.watchIntervalMs,
				tty: Boolean(process.stdout.isTTY) && !options.json,
			});
			return;
		}
		if (command === "code") {
			// Direct Code Mode call against the selected workspace's gateway — the
			// gateway's single `code` tool reaches the org's full app surface in its
			// sandbox. Bypasses the kernel (no Home turn / rationale / audit), so it
			// is an explicit power-user escape hatch, gated only by gateway scopes.
			const source = readCodeSource(options);
			if (!source) {
				throw new Error(
					'Usage: tedix code "<js>"  e.g.  tedix code \'async () => await discover.search({ query: "firecrawl" })\'  (or pipe the snippet via stdin)',
				);
			}
			// A result the gateway kept behind a handle is paged back in full:
			// the token budget bounds the model's view, not the CLI's.
			const codeClient = client;
			const normalized = await resolveCodeResult(
				(pageSource) => codeClient.runCode(pageSource),
				await runDirectCode(
					codeClient,
					source,
					options.codeDestructiveApprovalReason,
					{
						workspace: workspaceName,
						organization: options.organization,
						...(options.urlExplicit ? { url: options.url } : {}),
						everyOrganization:
							!options.organization && isMultiOrganizationMcpUrl(options.url),
					},
				),
			);
			console.log(
				formatCodeValue(codeOutputValue(normalized, !!options.codeMetadata), {
					json: options.json,
				}),
			);
			if (!normalized.failures && !normalized.truncated && canRecordScope) {
				recordSessionScope({
					workspace: workspaceName,
					organization: options.organization,
					...scopeFromWorkResult(normalized.value, scopeSession(process.env)),
				});
			}
			const { truncationHint, failures } = normalized;
			if (truncationHint) console.error(`\n[tedix] ${truncationHint}`);
			if (failures) {
				console.error(`\n${innerFailureMessage(failures)}`);
				process.exitCode = 1;
			}
			return;
		}
		if (command === "channel") {
			// stdout belongs to the MCP stdio transport from here on.
			const [host, ...eventNames] = (options.prompt ?? "")
				.trim()
				.split(/\s+/)
				.filter(Boolean);
			const filters = parseChannelFilters(options.flowParam);
			const channelClient = client;
			const subscriptionsFor =
				(requested: string[], agentSessionKey?: string) => async () =>
					planSubscriptions({
						agentSessionKey,
						listResult: await channelClient.rawRequest("events/list"),
						organizationId: await resolveThreadOrganizationId(channelClient),
						requested,
						filters,
					});
			if (host === "codex") {
				const [thread, ...codexEvents] = eventNames;
				if (!thread || !looksLikeUuid(thread)) throw new Error(channelUsage());
				const { codexDriver } = await import("./supervise-drivers");
				await runCodexEventChannel({
					client: channelClient,
					resolveSubscriptions: subscriptionsFor(
						codexEvents,
						`codex:${thread}:owner-host`,
					),
					driver: codexDriver(process.env),
					thread,
					cwd: process.cwd(),
					signal: commandAbort.signal,
					log: (line) => console.error(line),
				});
				return;
			}
			if (host !== "claude") throw new Error(channelUsage());
			const claudeSession = process.env.CLAUDE_CODE_SESSION_ID?.trim();
			await runEventChannel({
				client: channelClient,
				resolveSubscriptions: subscriptionsFor(
					eventNames,
					claudeSession ? `claude-code:${claudeSession}:owner-host` : undefined,
				),
				io: {
					input: process.stdin,
					write: (line) => process.stdout.write(`${line}\n`),
					log: (line) => console.error(line),
				},
				signal: commandAbort.signal,
			});
			return;
		}
		if (mcpRequest) {
			// Raw JSON-RPC against the selected gateway. Auth stays inside the
			// client, so a caller reaches new protocol methods (events/list,
			// events/poll) without ever handling the token.
			console.log(await runMcpCall(client, mcpRequest, commandAbort.signal));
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
				workspace: organizationContext.workspace,
				mcpUrl: options.url,
				bootstrapCache: fileNativeBootstrapCache(),
				nativeCacheScope: JSON.stringify([
					organizationContext.workspace,
					auth.source,
				]),
				signal: commandAbort.signal,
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
				workspace: organizationContext.workspace,
				mcpUrl: options.url,
				bootstrapCache: fileNativeBootstrapCache(),
				nativeCacheScope: JSON.stringify([
					organizationContext.workspace,
					auth.source,
				]),
				signal: commandAbort.signal,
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
				workspace: organizationContext.workspace,
				mcpUrl: options.url,
				bootstrapCache: fileNativeBootstrapCache(),
				nativeCacheScope: JSON.stringify([
					organizationContext.workspace,
					auth.source,
				]),
				signal: commandAbort.signal,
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
				workspace: organizationContext.workspace,
				mcpUrl: options.url,
				bootstrapCache: fileNativeBootstrapCache(),
				nativeCacheScope: JSON.stringify([
					organizationContext.workspace,
					auth.source,
				]),
				signal: commandAbort.signal,
			});
			return;
		}
		if (command === "capabilities") {
			process.exitCode = await runCapabilitiesCommand({
				client,
				json: options.json,
				positionals: options.positionals ?? [],
				workspace: organizationContext.workspace,
				mcpUrl: options.url,
				bootstrapCache: fileNativeBootstrapCache(),
				nativeCacheScope: JSON.stringify([
					organizationContext.workspace,
					auth.source,
				]),
				signal: commandAbort.signal,
			});
			return;
		}
		if (command === "providers") {
			process.exitCode = await runProvidersCommand({
				client,
				json: options.json,
				positionals: options.positionals ?? [],
				workspace: organizationContext.workspace,
				mcpUrl: options.url,
				bootstrapCache: fileNativeBootstrapCache(),
				nativeCacheScope: JSON.stringify([
					organizationContext.workspace,
					auth.source,
				]),
				signal: commandAbort.signal,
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
				workspace: organizationContext.workspace,
				mcpUrl: options.url,
				bootstrapCache: fileNativeBootstrapCache(),
				nativeCacheScope: JSON.stringify([
					organizationContext.workspace,
					auth.source,
				]),
				signal: commandAbort.signal,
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
						...options.memoryExport,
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
					workspace: organizationContext.workspace,
					mcpUrl: options.url,
					bootstrapCache: fileNativeBootstrapCache(),
					nativeCacheScope: JSON.stringify([
						organizationContext.workspace,
						auth.source,
					]),
					signal: commandAbort.signal,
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
						workspace: organizationContext.workspace,
						mcpUrl: options.url,
						bootstrapCache: fileNativeBootstrapCache(),
						nativeCacheScope: JSON.stringify([
							organizationContext.workspace,
							auth.source,
						]),
						signal: commandAbort.signal,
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
					signal: commandAbort.signal,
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
				workspace: organizationContext.workspace,
				mcpUrl: options.url,
				bootstrapCache: fileNativeBootstrapCache(),
				nativeCacheScope: JSON.stringify([
					organizationContext.workspace,
					auth.source,
				]),
				signal: commandAbort.signal,
			});
			return;
		}
		if (command === "roles") {
			process.exitCode = await runRolesCommand({
				client,
				json: options.json,
				positionals: options.positionals ?? [],
				yes: options.yes,
				workspace: organizationContext.workspace,
				mcpUrl: options.url,
				bootstrapCache: fileNativeBootstrapCache(),
				nativeCacheScope: JSON.stringify([
					organizationContext.workspace,
					auth.source,
				]),
				signal: commandAbort.signal,
			});
			return;
		}
		if (outputRequest) {
			const ctx = {
				client,
				workspace: organizationContext.workspace,
				mcpUrl: options.url,
				bootstrapCache: fileNativeBootstrapCache(),
				nativeCacheScope: JSON.stringify([
					organizationContext.workspace,
					auth.source,
				]),
				signal: commandAbort.signal,
			};
			process.stdout.write(
				await showOutput(
					(callable, input) => callConfiguredNativeTool(ctx, callable, input),
					outputRequest,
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
			process.exitCode = await runWorkflowCommand(
				options.prompt?.trim() ?? "",
				{
					client,
					color,
					json: options.json,
					...(options.limit ? { limit: options.limit } : {}),
				},
			);
			return;
		}
		if (command === "work") {
			// Typed Work calls use the authenticated gateway's configured native
			// catalog. The selected organization headers are already attached.
			process.exitCode = await runWork(options.prompt?.trim() ?? "", {
				recordScope: (scope) => {
					if (canRecordScope)
						recordSessionScope({
							workspace: workspaceName,
							organization: options.organization,
							...scope,
						});
				},
				client,
				color,
				json: options.json,
				workspace: workspaceName,
				authSource: auth.source,
				discardCredential: auth.discardCredential,
				mcpUrl: options.url,
				bootstrapCache: fileNativeBootstrapCache(),
				nativeCacheScope: JSON.stringify([
					organizationContext.workspace,
					auth.source,
				]),
				signal: commandAbort.signal,
				attemptStore: organizationScopedAttemptStore(
					createFileWorkAttemptStore(),
					organizationContext.workspace,
				),
				work: {
					...(options.workCommand ? { command: options.workCommand } : {}),
					...(options.flowWatch !== undefined
						? { watch: options.flowWatch }
						: {}),
					...(options.workAs ? { as: options.workAs } : {}),
					...(options.workHost ? { host: options.workHost } : {}),
					...(options.workLaunch ? { launch: true } : {}),
					...(options.workRepoKey !== undefined
						? { repoKey: options.workRepoKey }
						: {}),
					...(options.workPaths !== undefined
						? { paths: options.workPaths }
						: {}),
					...(options.workChangesFrom !== undefined
						? { changesFrom: options.workChangesFrom }
						: {}),
					...(options.workTools !== undefined
						? { tools: options.workTools }
						: {}),
					...(options.workProject ? { project: options.workProject } : {}),
					...(options.workParent !== undefined
						? { parent: options.workParent }
						: {}),
					...(options.workEpic !== undefined ? { epic: options.workEpic } : {}),
					...(options.workDisposition
						? { disposition: options.workDisposition }
						: {}),
					...(options.workMine ? { mine: true } : {}),
					...(options.all ? { all: true } : {}),
					...(options.workReason ? { reason: options.workReason } : {}),
					...(options.workOf ? { of: options.workOf } : {}),
					...(options.workNote ? { note: options.workNote } : {}),
					...(options.workEvent ? { event: options.workEvent } : {}),
					...(options.workCampaign ? { campaign: options.workCampaign } : {}),
					...(options.workContentIds
						? { contentIds: options.workContentIds }
						: {}),
					...(options.workValidUntil
						? { validUntil: options.workValidUntil }
						: {}),
					...(options.workEvidence ? { evidence: options.workEvidence } : {}),
					...(options.workDoneWhen ? { doneWhen: options.workDoneWhen } : {}),
					...(options.workInput ? { input: options.workInput } : {}),
					...(options.workTaskContract
						? { taskContract: options.workTaskContract }
						: {}),
					...(options.workOutcome ? { outcome: options.workOutcome } : {}),
					...(options.workCommits?.length
						? { commit: options.workCommits }
						: {}),
					...(options.workClaimKey ? { claimKey: options.workClaimKey } : {}),
					...(options.workEvidenceKind
						? { evidenceKind: options.workEvidenceKind }
						: {}),
					...(options.workEvidenceMediaType
						? { evidenceMediaType: options.workEvidenceMediaType }
						: {}),
					...(options.workEvidenceLabel
						? { evidenceLabel: options.workEvidenceLabel }
						: {}),
					...(options.workEvidenceMetadata
						? { evidenceMetadata: options.workEvidenceMetadata }
						: {}),
					...(options.workNoDeliver ? { noDeliver: true } : {}),
					...(options.idempotencyKey
						? { idempotencyKey: options.idempotencyKey }
						: {}),
					...(options.workDesc ? { desc: options.workDesc } : {}),
					...(options.workTitle ? { title: options.workTitle } : {}),
					...(options.workExpectedVersion
						? { expectedVersion: options.workExpectedVersion }
						: {}),
					...(options.workRisk ? { risk: options.workRisk } : {}),
					...(options.workTaskDeadline
						? { taskDeadline: options.workTaskDeadline }
						: {}),
					...(options.workRenewPurpose ? { renewPurpose: true } : {}),
					...(options.workDescriptionFile
						? { descriptionFile: options.workDescriptionFile }
						: {}),
					...(options.workOwner ? { owner: options.workOwner } : {}),
					...(options.workKind ? { kind: options.workKind } : {}),
					...(options.workPriority ? { priority: options.workPriority } : {}),
					...(options.workReviewPolicy === undefined
						? {}
						: { reviewPolicy: options.workReviewPolicy }),
					...(options.workApprovalReviewer === undefined
						? {}
						: { approvalReviewer: options.workApprovalReviewer }),
					...(options.workObjective
						? { objective: options.workObjective }
						: {}),
					...(options.workClass ? { workClass: options.workClass } : {}),
					...(options.workExpires ? { expires: options.workExpires } : {}),
					...(options.workExecutor ? { executor: options.workExecutor } : {}),
					...(options.workModel ? { model: options.workModel } : {}),
					...(options.workExecutorTedi
						? { executorTedi: options.workExecutorTedi }
						: {}),
					...(options.workWorktree ? { worktree: true } : {}),
					...(options.workLane ? { lane: true } : {}),
					...(options.workInterrupt ? { interrupt: true } : {}),
					...(options.workWorktreeRoot
						? { worktreeRoot: options.workWorktreeRoot }
						: {}),
					...(options.workSession ? { session: options.workSession } : {}),
					since: options.workSince,
					...(options.workChangedSince
						? { changedSince: options.workChangedSince }
						: {}),
					...(options.workChangedUntil
						? { changedUntil: options.workChangedUntil }
						: {}),
					...(options.workReadiness
						? { readiness: options.workReadiness }
						: {}),
					...(options.cursor ? { cursor: options.cursor } : {}),
					...(options.workVia ? { via: options.workVia } : {}),
					...(options.workTo ? { to: options.workTo } : {}),
					...(options.workDone ? { done: options.workDone } : {}),
					...(options.workOperatorOverride ? { operatorOverride: true } : {}),
					...(options.workContradicts ? { contradicts: true } : {}),
					editComment: options.workEditComment,
					deleteComment: options.workDeleteComment,
					...(options.limit ? { limit: options.limit } : {}),
					...(options.offset ? { offset: options.offset } : {}),
				},
			});
			if (process.exitCode === 0 && canRecordScope)
				recordSessionScope({
					workspace: workspaceName,
					organization: options.organization,
					...(options.workProject ? { projectId: options.workProject } : {}),
				});
			return;
		}
		if (command === "tedis") {
			process.exitCode = await runTedisCommand(options.prompt, ctx, options);
			return;
		}
		if (command === "tedi") {
			process.exitCode = await runTediCommand(
				options.prompt,
				ctx,
				options,
				auth,
			);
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
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		await teardown();
	}
}
