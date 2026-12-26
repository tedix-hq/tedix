import { parseEventWebhook } from "./events";
import { runWhoCommand } from "./who";
import { parseOptions } from "./options";
import { membersPaginationError } from "./members";
import { resolveAuth } from "./auth-resolve";
import { findCommand } from "./commands";
import {
	commandMap,
	exitCodeHelp,
	machineHelp,
	rootHelp,
	topLevelHelp,
} from "./command-help";
import { findTopLevelCommand } from "./command-registry";
import { readWorkspaceCredentials } from "./credential-store";
import { parseMcpCallRequest } from "./mcp-call";
import { runPoppyCommand } from "./poppy";
import { errorText } from "./format-trace-inspect";
import { fileDiscoveryCache } from "./discovery-cache";
import { TedixHomeClient } from "./home-client";
import { resetTerminalModes } from "./interrupt";
import { isMultiOrganizationMcpUrl } from "./oauth-scope-selection";
import { CLI_VERSION } from "./shared";
import { parseOutputShow } from "./output-show";
import { reloadSupervisorAfterUpdate } from "./supervise-launch-agent";
import { runUpdateCommand } from "./update";
import { runRollbackCommand } from "./update-install";
import { resolveCliTarget, resolveCliSelectors } from "./organization-target";
import { outputUsage, parseOutputListRequest } from "./output";
import { LOCAL_COMMANDS, rejectUnsupportedJson } from "./cli-entry-options";
import {
	listAccountOrganizations,
	listWorkspaceProfiles,
	runAuthCommand,
	runLogoutCommand,
	useWorkspaceProfile,
} from "./cli-account-commands";
import { runAgentCommand } from "./cli-agent-command";
import { runLoginCommand } from "./cli-login-command";
import { prepareCliThread } from "./cli-threads-command";
import { dispatchGatewayCommand } from "./cli-gateway-commands";
import { personTerminalHeaders } from "./person-terminal";
import { requireCommitCheckout } from "./local-context";

export async function runGatewayCommand() {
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
	if (
		command === "work" &&
		options.positionals?.[0] === "settle" &&
		options.workCommits?.some((value) => value.trim())
	)
		requireCommitCheckout();
	if (supervisorActivity && options.positionals?.length !== 1)
		throw new Error("Usage: tedix host-agent activity [--json]");
	if (command === "members") {
		const error = membersPaginationError({
			positionals: options.positionals ?? [],
			limit: options.limit,
			offset: options.offset,
		});
		if (error) {
			console.error(error);
			process.exitCode = 2;
			return;
		}
	}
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
	// Account and agent commands manage their own credentials before gateway authentication.
	if (command === "auth") return runAuthCommand(options);
	if (command === "agent") return runAgentCommand(options);
	if (command === "workspaces") return listWorkspaceProfiles(options);
	if (command === "use") return useWorkspaceProfile(options);
	if (command === "orgs") return listAccountOrganizations(options);
	if (command === "logout") return runLogoutCommand(options);
	if (command === "login") return runLoginCommand(options);

	const selectors = resolveCliSelectors(options);
	const workspaceName = selectors.workspace;
	// A run is lost if these calls wait too long for a credential.
	const keepsRunAlive =
		process.env.TEDIX_CLI_COMPONENT === "dispatcher" ||
		(command === "work" &&
			["heartbeat", "settle", "complete"].includes(
				options.positionals?.[0] ?? "",
			));
	const auth = await resolveAuth(options, selectors, keepsRunAlive);

	// `who` runs AFTER the credential and BEFORE any workspace or gateway call.
	// Both halves are deliberate. It needs an account because the point of
	// shipping it is to meet the person running it — but it must never need an
	// organization, because a new account has none, and this is the only command
	// with something true to say before one exists. It calls no gateway: the
	// answer comes from the git history already on the caller's disk.
	if (command === "who") {
		process.exitCode = await runWhoCommand({
			paths: (options.whoPaths ?? "")
				.split(",")
				.map((entry) => entry.trim())
				.filter(Boolean),
			// parseOptions already rejected a non-positive or non-numeric window.
			hours: options.whoHours === undefined ? 24 : Number(options.whoHours),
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
			headers: {
				...auth.headers,
				...organizationContext.headers,
				...personTerminalHeaders(command, auth),
			},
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
		if (await prepareCliThread(command, client, options)) return;
		await dispatchGatewayCommand({
			command,
			options,
			spec,
			client,
			auth,
			workspaceName,
			targetWorkspace: organizationContext.workspace,
			signal: commandAbort.signal,
			canRecordScope,
			supervisorActivity,
			mcpRequest,
			eventWebhook,
			outputRequest,
			outputListRequest,
		});
	} finally {
		process.off("SIGINT", onSignal);
		process.off("SIGTERM", onSignal);
		await teardown();
	}
}
