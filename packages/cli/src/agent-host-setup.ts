import { createInterface } from "node:readline/promises";
import { join } from "node:path";
import {
	HOSTS,
	agentHostSetupUsage,
	parseAgentHostSetupArgs,
	type AgentHost,
} from "./agent-host-setup-args";
import { REMOVABLE_HOSTS, removeTedix } from "./agent-host-remove";
import {
	readAgentHostGrantClaims,
	readAgentHostProfile,
	revokeAgentHostGrants,
} from "./agent-host-grant";
import {
	cursorConfigDirectory,
	cursorMcpFile,
	cursorStatus,
	setupCursor,
} from "./cursor-config";
import {
	antigravityConfigDirectory,
	antigravityMcpFile,
	antigravityStatus,
	setupAntigravity,
} from "./antigravity-config";
import { devinConfigDirectory, setupDevin } from "./devin-config";
import { asRecord, profileAccount } from "./host-profile-read";
import {
	hostStatus,
	installedPlugin,
	marketplaceSource,
	readJson,
	runHostCommand,
	setupCommands,
	type HostCommandRunner,
} from "./host-setup-reads";
import {
	devinStatus,
	verifyAntigravity,
	verifyCursor,
	verifyHost,
} from "./host-verify";
import {
	opencodeConfigFile,
	opencodeStatus,
	setupOpencode,
	syncOpencodeOrganizationSetup,
} from "./opencode-config";
import { resolveStoredCliTarget } from "./organization-target";
import { readRunnerPolicy } from "./runner-policy-client";
import { loadT3 } from "./t3";
import { vaultCliStatuses } from "./vault-cli";

export async function runAgentHostSetup(
	args: string[],
	run: HostCommandRunner = runHostCommand,
	confirm?: (prompt: string) => Promise<boolean>,
): Promise<number> {
	if (args[0] === "sync-opencode") {
		let workspace = "";
		let organization = "";
		let json = false;
		for (let i = 1; i < args.length; i++) {
			const arg = args[i]!;
			if (arg === "--workspace" && args[i + 1]) workspace = args[++i]!;
			else if (arg === "--organization" && args[i + 1])
				organization = args[++i]!;
			else if (arg === "--json") json = true;
			else throw new Error(`Unknown sync-opencode option: ${arg}`);
		}
		const scope = resolveStoredCliTarget({
			workspace: workspace || undefined,
			organization: organization || undefined,
		});
		const policy = await readRunnerPolicy(scope, process.env);
		const synced = syncOpencodeOrganizationSetup(
			policy?.policy.opencodeSetup,
			process.env,
		);
		if (json) console.log(JSON.stringify(synced, null, 2));
		else
			console.log(
				synced.providersUpdated.length || synced.credentialsSynced.length
					? `OpenCode organization setup synced (${synced.providersUpdated.length} provider(s), ${synced.credentialsSynced.length} credential(s)).`
					: "No organization OpenCode setup configured.",
			);
		return 0;
	}
	if (args.includes("--remove")) {
		const hosts = REMOVABLE_HOSTS.filter((host) => args.includes(`--${host}`));
		if (
			hosts.length !== 1 ||
			args.length !== 2 + Number(args.includes("--yes"))
		)
			throw new Error(
				"Use --remove with exactly one of --codex, --claude, --cursor, --antigravity, --devin, --opencode or --t3.",
			);
		const host = hosts[0]!;
		if (
			!args.includes("--yes") &&
			!(await (confirm ?? promptForConsent)(
				`Remove Tedix from ${host}? Its Tedix sign-in, plugin, hooks and connection go; ${host} itself and its own account stay. Continue?`,
			))
		) {
			console.log("Nothing was removed.");
			return 1;
		}
		const revoked = await revokeAgentHostGrants(host);
		const done =
			host === "t3"
				? ((await loadT3()).remove?.() ?? []).map(
						(path) => `removed Tedix from ${path}`,
					)
				: removeTedix(host, (command, rest) => run(command, rest));
		if (revoked) done.unshift("ended this agent's Tedix sign-in on the server");
		console.log(
			done.length
				? `${host}: ${done.join("; ")}. Connect it again with tedix setup agents --${host}.`
				: `${host}: Tedix was not set up there; nothing to remove.`,
		);
		return 0;
	}
	if (args.includes("--sign-ins")) {
		const allowed = new Set([
			"--sign-ins",
			"--json",
			"--files-only",
			"--codex",
			"--claude",
			"--cursor",
			"--antigravity",
			"--devin",
			"--opencode",
			"--t3",
		]);
		if (
			args.some((arg) => !allowed.has(arg)) ||
			new Set(args).size !== args.length ||
			!args.includes("--json")
		)
			throw new Error(
				"Use --sign-ins --json with optional host selectors and --files-only.",
			);
		const includeKeychain = !args.includes("--files-only");
		const hosts = REMOVABLE_HOSTS.filter((host) => args.includes(`--${host}`));
		const selected = hosts.length ? hosts : [...REMOVABLE_HOSTS];
		const result = await Promise.all(
			selected.map(async (host) => ({
				host,
				signIns: await readAgentHostGrantClaims(host, {
					includeKeychain,
				}).catch(() => []),
			})),
		);
		console.log(JSON.stringify({ hosts: result }, null, 2));
		return 0;
	}
	if (args.includes("--verify")) {
		const hosts = REMOVABLE_HOSTS.filter((host) => args.includes(`--${host}`));
		if (hosts.length !== 1 || args.length !== 2 || new Set(args).size !== 2)
			throw new Error(
				"Use --verify with exactly one of --codex, --claude, --cursor, --antigravity, --devin, --opencode or --t3.",
			);
		const host = hosts[0]!;
		let account: string | undefined;
		if (host === "devin" || host === "opencode") {
			const result = asRecord(await readAgentHostProfile(host));
			if (result?.isError !== true)
				account =
					profileAccount(result?.structuredContent) ??
					profileAccount(result?.content);
			if (!account)
				throw new Error(
					`Could not read the Tedix profile for ${host}. Check its Tedix sign-in inside the agent.`,
				);
		} else if (host === "t3") {
			const t3Adapter = await loadT3();
			await t3Adapter.verifySetup?.();
		} else if (host === "cursor") account = verifyCursor();
		else if (host === "antigravity") account = verifyAntigravity();
		else account = await verifyHost(host, run);
		console.log(
			`${host}: a Tedix profile read succeeded inside the tool${account ? `, as ${account}` : ""}.`,
		);
		return 0;
	}
	if (
		args.includes("--status") &&
		!args.includes("--devin") &&
		!args.includes("--cursor") &&
		!args.includes("--antigravity") &&
		!args.includes("--opencode") &&
		!args.includes("--t3")
	) {
		const json = args.includes("--json");
		const options = parseAgentHostSetupArgs(
			args.filter((arg) => arg !== "--json"),
		);
		if (
			args.filter((arg) => arg === "--json").length > 1 ||
			options.dryRun ||
			options.yes
		)
			throw new Error("Use --status with optional host selectors and --json.");
		const selected = options.hosts.length ? options.hosts : [...HOSTS];
		const [hosts, t3Status] = await Promise.all([
			Promise.all(selected.map((host) => hostStatus(host, run))),
			!options.hosts.length
				? loadT3()
						.then((adapter) => adapter.setupStatus?.())
						.catch(() => undefined)
				: Promise.resolve(undefined),
		]);
		if (json)
			console.log(
				JSON.stringify(
					{
						hosts: [
							...hosts,
							...(!options.hosts.length
								? [
										devinStatus(),
										cursorStatus(),
										await antigravityStatus(),
										opencodeStatus(),
										...(t3Status ? [t3Status] : []),
									]
								: []),
						],
						...(!options.hosts.length ? { vaults: vaultCliStatuses() } : {}),
					},
					null,
					2,
				),
			);
		else
			for (const status of hosts) {
				console.log(
					`${status.host}: plugin ${status.installed ? (status.enabled ? "installed and enabled" : "disabled") : "absent"}; account ${status.account ?? "unknown"}.`,
				);
				if (status.host === "codex")
					console.log(
						`codex: MCP 2026-07-28 ${status.protocolEnabled === true ? "enabled" : status.protocolEnabled === false ? "disabled; run codex features enable mcp_2026_07_28, then restart Codex" : "unverified; run codex features list"}.`,
					);
				console.log(
					`${status.host}: Connect OAuth ${status.readVerifiedAt ? "verified" : status.signedIn === false ? "not logged in" : "unverified"}; hook trust: ${status.hookTrust ?? "check /hooks"}; read: ${status.readVerifiedAt ? `verified at ${status.readVerifiedAt}` : `unverified; run tedix setup agents --${status.host} --verify`}.`,
				);
				if (status.problem) console.error(status.problem);
			}
		if (!json && !options.hosts.length) {
			const opencode = opencodeStatus();
			if (opencode.found)
				console.log(
					`opencode: plugin ${opencode.current ? `installed${opencode.version ? ` (v${opencode.version})` : ""}` : opencode.installed ? "installed from an older copy; run tedix setup agents --opencode --yes" : "absent; run tedix setup agents --opencode --yes"}; Connect OAuth: check opencode mcp list.`,
				);
			if (opencode.problem) console.error(opencode.problem);
			const cursor = cursorStatus();
			if (cursor.found)
				console.log(
					`cursor: Tedix MCP ${cursor.installed ? "configured" : "absent; run tedix setup agents --cursor --yes"}${cursor.version ? `; agent ${cursor.version}` : ""}; Connect OAuth: check Cursor's MCP settings.`,
				);
			if (cursor.problem) console.error(cursor.problem);
			const antigravity = await antigravityStatus();
			if (antigravity.found)
				console.log(
					`antigravity: Tedix MCP ${antigravity.installed ? "configured" : "absent; run tedix setup agents --antigravity --yes"}${antigravity.version ? `; agy ${antigravity.version}` : ""}; sign-in: check Antigravity's MCP settings.`,
				);
			if (antigravity.problem) console.error(antigravity.problem);
		}
		return 0;
	}
	if (args.includes("--json"))
		throw new Error("Use --json only with --status.");
	if (args.includes("--opencode")) {
		if (
			new Set(args).size !== args.length ||
			args.some(
				(arg) =>
					!["--opencode", "--yes", "--dry-run", "--status"].includes(arg),
			) ||
			(args.includes("--status") && args.includes("--yes"))
		)
			throw new Error("Use --opencode with --yes, --dry-run or --status only");
		if (args.includes("--status")) {
			const status = opencodeStatus();
			console.log(
				`opencode: ${status.found ? "found" : "not found"}; Tedix plugin ${status.current ? `installed${status.version ? ` (v${status.version})` : ""}` : status.installed ? "installed from an older copy" : "absent"}.`,
			);
			if (status.problem) console.error(status.problem);
			return 0;
		}
		console.log(
			`OpenCode: download the Tedix plugin from tedix-hq/tedix-plugins and add it to ${opencodeConfigFile()}, replacing any earlier Tedix plugin entry; the old file is backed up first.`,
		);
		if (args.includes("--dry-run")) return 0;
		if (
			!args.includes("--yes") &&
			!(await (confirm ?? promptForConsent)("Add Tedix to OpenCode? [Y/n] "))
		)
			return 0;
		const { configPath, backup } = await setupOpencode();
		console.log(
			`OpenCode configured in ${configPath}${backup ? `; previous settings saved as ${backup}` : ""}. Sign in with opencode mcp auth tedix, then start a new OpenCode session.`,
		);
		return 0;
	}
	if (args.includes("--t3")) {
		if (
			new Set(args).size !== args.length ||
			args.some(
				(arg) => !["--t3", "--yes", "--dry-run", "--status"].includes(arg),
			) ||
			(args.includes("--status") && args.includes("--yes"))
		)
			throw new Error("Use --t3 with --yes, --dry-run or --status only");
		const t3Adapter = await loadT3();
		const label = t3Adapter.productName ?? "T3";
		if (args.includes("--status")) {
			const status = t3Adapter.setupStatus?.();
			console.log(
				`t3: ${status?.found ? "found" : "not found"}; Tedix MCP ${status?.installed ? (status.enabled === false ? "disabled" : "configured") : "absent"}${status?.version ? `; version ${status.version}` : ""}; local server ${status?.serverRunning ? "running" : "stopped"}.`,
			);
			return 0;
		}
		const targetFile = t3Adapter.settingsPath?.() ?? "settings.json";
		console.log(
			`${label}: add the Tedix MCP server to ${targetFile}; the previous settings file is backed up first.`,
		);
		if (args.includes("--dry-run")) return 0;
		if (
			!args.includes("--yes") &&
			!(await (confirm ?? promptForConsent)(`Add Tedix to ${label}? [Y/n] `))
		)
			return 0;
		const result = t3Adapter.setup?.();
		console.log(
			`${label} configured${result?.settingsPath ? ` in ${result.settingsPath}` : ""}${result?.backup ? `; previous settings saved as ${result.backup}` : ""}. Open ${label} to start a new session with Tedix.`,
		);
		return 0;
	}
	if (args.includes("--antigravity")) {
		if (
			new Set(args).size !== args.length ||
			args.some(
				(arg) =>
					!["--antigravity", "--yes", "--dry-run", "--status"].includes(arg),
			) ||
			(args.includes("--status") && args.includes("--yes"))
		)
			throw new Error(
				"Use --antigravity with --yes, --dry-run or --status only",
			);
		if (args.includes("--status")) {
			const status = await antigravityStatus();
			console.log(
				`antigravity: ${status.found ? "found" : "not found"}; Tedix MCP ${status.installed ? "configured" : "absent"}${status.version ? `; agent ${status.version}` : ""}.`,
			);
			if (status.problem) console.error(status.problem);
			return 0;
		}
		console.log(
			`Antigravity: write the Tedix MCP server and lifecycle hooks into ${antigravityMcpFile()} and ${join(antigravityConfigDirectory(), "hooks.json")}; the previous files are backed up first.`,
		);
		if (args.includes("--dry-run")) return 0;
		if (
			!args.includes("--yes") &&
			!(await (confirm ?? promptForConsent)("Add Tedix to Antigravity? [Y/n] "))
		)
			return 0;
		const { mcpPath, backups } = setupAntigravity();
		console.log(
			`Antigravity configured in ${mcpPath}${backups.length ? `; previous settings saved as ${backups.join(", ")}` : ""}. Sign in to Tedix from Antigravity's MCP settings, then start a new Antigravity session.`,
		);
		return 0;
	}
	if (args.includes("--cursor")) {
		if (
			new Set(args).size !== args.length ||
			args.some(
				(arg) => !["--cursor", "--yes", "--dry-run", "--status"].includes(arg),
			) ||
			(args.includes("--status") && args.includes("--yes"))
		)
			throw new Error("Use --cursor with --yes, --dry-run or --status only");
		if (args.includes("--status")) {
			const status = cursorStatus();
			console.log(
				`cursor: ${status.found ? "found" : "not found"}; Tedix MCP ${status.installed ? "configured" : "absent"}${status.version ? `; agent ${status.version}` : ""}.`,
			);
			if (status.problem) console.error(status.problem);
			return 0;
		}
		console.log(
			`Cursor: write the Tedix MCP server and lifecycle hooks into ${cursorMcpFile()} and ${join(cursorConfigDirectory(), "hooks.json")}; the previous files are backed up first.`,
		);
		if (args.includes("--dry-run")) return 0;
		if (
			!args.includes("--yes") &&
			!(await (confirm ?? promptForConsent)("Add Tedix to Cursor? [Y/n] "))
		)
			return 0;
		const { mcpPath, backups } = setupCursor();
		console.log(
			`Cursor configured in ${mcpPath}${backups.length ? `; previous settings saved as ${backups.join(", ")}` : ""}. Sign in to Tedix from Cursor's MCP settings (or \`agent mcp login tedix\`), then start a new Cursor session.`,
		);
		return 0;
	}
	if (args.includes("--devin")) {
		if (
			new Set(args).size !== args.length ||
			(args.includes("--status") && args.includes("--update"))
		)
			throw new Error("Duplicate or conflicting Devin setup options");
		if (
			args.some(
				(arg) =>
					!["--devin", "--yes", "--dry-run", "--status", "--update"].includes(
						arg,
					),
			)
		)
			throw new Error("Use --devin separately from other host targets");
		console.log(
			`Devin: merge Tedix hooks and MCP in ${devinConfigDirectory()}; disable Claude config imports to avoid duplicate and incompatible hooks; disable automatic attribution.`,
		);
		if (args.includes("--dry-run") || args.includes("--status")) {
			console.log(
				"OAuth, hook dispatch and authorized reads are unverified. Run devin mcp login tedix after setup.",
			);
			return 0;
		}
		if (
			!args.includes("--yes") &&
			!(await (confirm ?? promptForConsent)(
				"Merge Devin configuration? [Y/n] ",
			))
		)
			return 0;
		setupDevin();
		console.log(
			"Devin configured. Run devin mcp login tedix, then start a new Devin session and verify one read. Repository AGENTS.md loads natively. Claude config imports are disabled for Devin; existing Claude files are untouched.",
		);
		return 0;
	}
	if (args.length === 1 && (args[0] === "--help" || args[0] === "-h")) {
		console.log(agentHostSetupUsage());
		return 0;
	}
	const options = parseAgentHostSetupArgs(args);
	const selected = options.hosts.length ? options.hosts : [...HOSTS];
	const available = selected.filter(
		(host) => run(host, ["--version"]).status === 0,
	);
	if (available.length === 0) {
		console.error("Codex or Claude Code is not installed on this machine.");
		return 1;
	}
	for (const host of selected.filter((item) => !available.includes(item)))
		console.error(`${host} is unavailable on PATH; skipping it.`);

	const pending: Array<{
		host: AgentHost;
		commands: string[][];
		previousVersion?: string;
	}> = [];
	let failures = options.hosts.length ? selected.length - available.length : 0;
	for (const host of available) {
		try {
			const current = installedPlugin(
				host,
				readJson(host, ["plugin", "list", "--json"], run),
			);
			const source = marketplaceSource(
				host,
				readJson(host, ["plugin", "marketplace", "list", "--json"], run),
				current.source,
			);
			console.log(
				`${host}: plugin ${current.installed ? `${current.enabled ? "installed and enabled" : "installed but disabled"}${current.version ? ` (v${current.version})` : ""}` : "absent"}; marketplace ${source}; OAuth and read ${host === "codex" ? "checked below" : "unverified"}.`,
			);
			if (host === "codex") {
				const feature = run(host, ["features", "list"]);
				const modernProtocol =
					feature.status === 0
						? feature.stdout.match(
								/^mcp_2026_07_28\s+.*\s+(true|false)\s*$/m,
							)?.[1]
						: undefined;
				console.log(
					`codex: MCP 2026-07-28 ${modernProtocol === "true" ? "enabled" : modernProtocol === "false" ? "disabled; run codex features enable mcp_2026_07_28, then restart Codex" : "unverified; run codex features list"}. Tedix Connect requires this host protocol.`,
				);
				const mcp = run(host, ["mcp", "list"]);
				const row =
					mcp.status === 0
						? mcp.stdout
								.split("\n")
								.find((line) =>
									/^tedix\s+https:\/\/connect\.mcp\.tedix\.dev\/mcp\s/.test(
										line,
									),
								)
						: undefined;
				console.log(
					`codex: Connect OAuth ${row?.includes("Not logged in") ? "not logged in" : row ? "status requires an authorized read" : "unverified"}; hook trust: check /hooks; read: unverified until a host tool call succeeds.`,
				);
			} else
				console.log(
					"claude: Connect OAuth: check /mcp; hook trust: check /hooks; read: unverified until a host tool call succeeds.",
				);
			if (options.status || (current.installed && !options.update)) continue;
			if (options.update && !current.installed) {
				console.log(
					`${host}: no installed plugin to update; run tedix setup agents --${host} first.`,
				);
				continue;
			}
			if (source === "absent" && current.installed)
				throw new Error(
					`${host} plugin has no matching marketplace; inspect its source before updating`,
				);
			if (source === "local")
				console.log(
					`${host}: update uses your existing local checkout. Inspect and refresh that checkout first; Tedix will not change its Git state or switch marketplaces.`,
				);
			pending.push({
				host,
				commands: setupCommands(host, source, options.update, current.source),
				previousVersion: current.version,
			});
		} catch (error) {
			console.error(error instanceof Error ? error.message : String(error));
			failures++;
		}
	}

	if (pending.length) {
		console.log("\nTedix agent setup will run:");
		for (const { host, commands } of pending)
			for (const command of commands)
				console.log(`  ${host} ${command.join(" ")}`);
		console.log(`The plugin includes skills and the https://connect.mcp.tedix.dev/mcp connection.
Review its source before installing:
https://github.com/tedix-hq/tedix-plugins`);
		if (!options.dryRun) {
			if (!options.yes) {
				if (!confirm && !process.stdin.isTTY)
					throw new Error("Run in a terminal to confirm setup, or pass --yes.");
				const approved = confirm
					? await confirm("Install these host plugins? [Y/n] ")
					: await promptForConsent("Install these host plugins? [Y/n] ");
				if (!approved) {
					console.log("Agent setup cancelled; no host plugins were installed.");
					return failures ? 1 : 0;
				}
			}
			for (const { host, commands, previousVersion } of pending) {
				try {
					for (const command of commands) {
						const result = run(host, command, true);
						if (result.status !== 0)
							throw new Error(
								`${host} ${command.join(" ")} failed (exit ${result.status})`,
							);
					}
					const verified = installedPlugin(
						host,
						readJson(host, ["plugin", "list", "--json"], run),
					);
					if (!verified.installed)
						throw new Error(
							`${host} did not report the Tedix plugin after installation`,
						);
					console.log(
						`${host}: Tedix plugin ${options.update ? (previousVersion && verified.version === previousVersion ? `still at v${previousVersion}; host reported no version change` : `updated${verified.version ? ` to v${verified.version}` : ""}`) : `installed${verified.version ? ` at v${verified.version}` : ""}`}${verified.enabled ? " and enabled" : "; enable it in the host"}. Restart the host or start a new chat, then review hook trust and verify one read.`,
					);
				} catch (error) {
					console.error(error instanceof Error ? error.message : String(error));
					failures++;
				}
			}
		}
	}
	if (!options.dryRun) {
		console.log(`\nNext: sign in to Tedix inside each host and review its organization and scopes.
Codex: enable MCP 2026-07-28 when status reports it disabled, restart Codex, then run codex mcp login tedix
connections.read permits reviewed connected-provider reads, subject to the provider grant; write and destructive operations remain excluded. Updating the plugin does not expand an existing grant: reconnect and review fresh consent.
Claude Code: open /mcp and connect Tedix. In a running session, use /reload-plugins.
Review the bundled hooks in each host's /hooks view. Codex skips them until you trust them.
To opt in to the read-only preflight, start the host with TEDIX_PLUGIN_PREFLIGHT=1.
The Tedix CLI login and each host's MCP login are separate.`);
	}
	return failures ? 1 : 0;
}

async function promptForConsent(message: string): Promise<boolean> {
	const prompt = createInterface({
		input: process.stdin,
		output: process.stdout,
	});
	try {
		const answer = (await prompt.question(message)).trim().toLowerCase();
		return answer === "" || answer === "y" || answer === "yes";
	} finally {
		prompt.close();
	}
}
