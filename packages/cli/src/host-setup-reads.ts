import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentHost } from "./agent-host-setup-args";
import { codexSetup } from "./codex-host-setup";
import { credentialDirectory } from "./credential-store";
import { asRecord } from "./host-profile-read";

type CommandResult = { status: number; stdout: string; stderr: string };
export type HostCommandRunner = (
	command: AgentHost,
	args: string[],
	interactive?: boolean,
	env?: Record<string, string>,
) => CommandResult;

interface PluginSource {
	repo: string;
	id: string;
	marketplace: string;
}
/** The published plugin repository; every new install comes from here. */
const PUBLISHED: PluginSource = {
	repo: "tedix-hq/tedix-plugins",
	id: "tedix@tedix-plugins",
	marketplace: "tedix-plugins",
};
/**
 * Installs made from the source repository before the plugin had its own.
 * They count as installed and update from where they came; setup never adds
 * a second copy beside one.
 */
const EARLIER: Record<AgentHost, PluginSource> = {
	codex: {
		repo: "tedix-hq/tedix",
		id: "tedix@tedix-repo",
		marketplace: "tedix-repo",
	},
	claude: { repo: "tedix-hq/tedix", id: "tedix@tedix", marketplace: "tedix" },
};

export function runHostCommand(
	command: AgentHost,
	args: string[],
	interactive = false,
	env: Record<string, string> = {},
): CommandResult {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		stdio: interactive ? "inherit" : "pipe",
		// A tool that refreshes its plugin sources first can take a minute to
		// answer, and fetching the plugin source takes minutes on a slow line:
		// Claude Code gives up after two minutes unless told otherwise.
		timeout: interactive ? 900_000 : 120_000,
		env: {
			CLAUDE_CODE_PLUGIN_GIT_TIMEOUT_MS: "840000",
			...process.env,
			...env,
			TEDIX_AGENT_SESSION: undefined,
			TEDIX_EXTERNAL_AGENT: undefined,
		},
		maxBuffer: 2 * 1024 * 1024,
	});
	return {
		status: result.error ? 127 : (result.status ?? 1),
		stdout: result.stdout ?? "",
		stderr: result.error?.message ?? result.stderr ?? "",
	};
}

export function readJson(
	command: AgentHost,
	args: string[],
	run: HostCommandRunner,
): unknown {
	const result = run(command, args);
	if (result.status !== 0)
		throw new Error(
			`${command} ${args.join(" ")} failed: ${result.stderr.trim() || result.stdout.trim() || `exit ${result.status}`}`,
		);
	try {
		return JSON.parse(result.stdout) as unknown;
	} catch {
		throw new Error(`${command} ${args.join(" ")} did not return JSON`);
	}
}

export function installedPlugin(
	host: AgentHost,
	value: unknown,
): {
	enabled: boolean;
	installed: boolean;
	version?: string;
	source: PluginSource;
} {
	const entries = host === "codex" ? asRecord(value)?.installed : value;
	if (!Array.isArray(entries))
		throw new Error(`${host} plugin list had an unexpected shape`);
	const records = entries.map(asRecord);
	const from = (source: PluginSource) =>
		records.find(
			(entry) => (host === "codex" ? entry?.pluginId : entry?.id) === source.id,
		);
	const plugin = from(PUBLISHED) ?? from(EARLIER[host]);
	return {
		source: plugin && !from(PUBLISHED) ? EARLIER[host] : PUBLISHED,
		installed: Boolean(plugin),
		enabled: plugin?.enabled === true,
		version: typeof plugin?.version === "string" ? plugin.version : undefined,
	};
}

export function marketplaceSource(
	host: AgentHost,
	value: unknown,
	from: PluginSource,
): "absent" | "git" | "local" {
	const entries = host === "codex" ? asRecord(value)?.marketplaces : value;
	if (!Array.isArray(entries))
		throw new Error(`${host} marketplace list had an unexpected shape`);
	const marketplace = entries
		.map(asRecord)
		.find((entry) => entry?.name === from.marketplace);
	if (!marketplace) return "absent";
	const source =
		host === "codex"
			? asRecord(marketplace.marketplaceSource)?.source
			: marketplace.repo;
	if (
		source === from.repo ||
		source === `https://github.com/${from.repo}` ||
		source === `https://github.com/${from.repo}.git`
	)
		return "git";
	if (
		host === "codex" &&
		asRecord(marketplace.marketplaceSource)?.sourceType === "local" &&
		typeof source === "string"
	)
		return "local";
	if (
		host === "claude" &&
		marketplace.source === "directory" &&
		typeof marketplace.path === "string"
	)
		return "local";
	throw new Error(
		`${host} has a ${from.marketplace} marketplace from an unknown source; inspect it in ${host} before continuing`,
	);
}

export function setupCommands(
	host: AgentHost,
	source: "absent" | "git" | "local",
	update: boolean,
	from: PluginSource,
): string[][] {
	if (update)
		return host === "codex"
			? [
					...(source === "git"
						? [["plugin", "marketplace", "upgrade", from.marketplace]]
						: []),
					["plugin", "add", from.id],
				]
			: [
					...(source === "git"
						? [["plugin", "marketplace", "update", from.marketplace]]
						: []),
					["plugin", "update", from.id],
				];
	return [
		...(source !== "absent"
			? []
			: [["plugin", "marketplace", "add", from.repo]]),
		[
			"plugin",
			host === "codex" ? "add" : "install",
			from.id,
			...(host === "claude" ? ["--scope", "user"] : []),
		],
	];
}

/**
 * What `--status --json` prints for one tool. `signedIn` is false only when
 * the tool itself reports that its Tedix connection is not signed in;
 * undefined means the tool gives no way to tell from outside.
 */
export interface AgentHostStatus {
	host: AgentHost | "devin";
	found: boolean;
	installed: boolean;
	enabled?: boolean;
	version?: string;
	signedIn?: boolean;
	/** The coding tool's own account, separate from its Tedix MCP sign-in. */
	account?: "signed-in" | "signed-out" | "unknown";
	/** "none": Codex has no Tedix hooks at all (the published plugin ships none). */
	hookTrust?: "trusted" | "untrusted" | "unknown" | "none";
	readVerifiedAt?: string;
	/** Codex only: whether the MCP protocol Tedix Connect needs is on. */
	protocolEnabled?: boolean;
	problem?: string;
}

const accountFingerprints = new WeakMap<AgentHostStatus, string>();

export async function hostStatus(
	host: AgentHost,
	run: HostCommandRunner,
): Promise<AgentHostStatus> {
	if (run(host, ["--version"]).status !== 0)
		return { host, found: false, installed: false };
	try {
		const plugin = installedPlugin(
			host,
			readJson(host, ["plugin", "list", "--json"], run),
		);
		const status: AgentHostStatus = { host, found: true, ...plugin };
		const auth = run(
			host,
			host === "codex" ? ["login", "status"] : ["auth", "status", "--json"],
		);
		const output = `${auth.stdout}\n${auth.stderr}`;
		accountFingerprints.set(
			status,
			createHash("sha256").update(output).digest("hex"),
		);
		status.account =
			host === "codex"
				? /not logged in/i.test(output)
					? "signed-out"
					: auth.status === 0 && /logged in/i.test(output)
						? "signed-in"
						: "unknown"
				: (() => {
						try {
							const loggedIn = JSON.parse(auth.stdout).loggedIn;
							return loggedIn === true
								? "signed-in"
								: loggedIn === false
									? "signed-out"
									: "unknown";
						} catch {
							return "unknown";
						}
					})();
		if (host === "codex") {
			const features = run(host, ["features", "list"]);
			const enabled =
				features.status === 0
					? features.stdout.match(
							/^mcp_2026_07_28\s+.*\s+(true|false)\s*$/m,
						)?.[1]
					: undefined;
			if (enabled) status.protocolEnabled = enabled === "true";
			const mcp = run(host, ["mcp", "list"]);
			if (
				mcp.status === 0 &&
				mcp.stdout
					.split("\n")
					.some(
						(line) => /^tedix\s/.test(line) && line.includes("Not logged in"),
					)
			)
				status.signedIn = false;
			if (plugin.installed && plugin.enabled && run === runHostCommand) {
				try {
					status.hookTrust = await codexSetup(false);
				} catch {
					status.hookTrust = "unknown";
				}
			}
		}
		try {
			const proof = JSON.parse(readFileSync(proofPath(host), "utf8"));
			const age = Date.now() - Date.parse(proof.at);
			if (
				plugin.installed &&
				plugin.enabled &&
				status.account === "signed-in" &&
				status.signedIn !== false &&
				status.protocolEnabled !== false &&
				age >= 0 &&
				age < 24 * 60 * 60_000 &&
				proof.fingerprint === proofFingerprint(host, status)
			) {
				status.readVerifiedAt = proof.at;
				status.signedIn = true;
			}
		} catch {
			/* No current successful host read. */
		}
		return status;
	} catch (error) {
		return {
			host,
			found: true,
			installed: false,
			problem: error instanceof Error ? error.message : String(error),
		};
	}
}

export const proofPath = (host: AgentHost) =>
	join(credentialDirectory(), `setup-read-${host}.json`);

/** Invalidate a read after account, plugin, configuration or credential changes. */
export function proofFingerprint(
	host: AgentHost,
	status: AgentHostStatus,
): string {
	const directory =
		host === "codex"
			? process.env.CODEX_HOME || join(homedir(), ".codex")
			: process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
	const hash = createHash("sha256").update(
		JSON.stringify([
			status.version,
			status.account,
			accountFingerprints.get(status),
		]),
	);
	for (const name of [
		"OPENAI_API_KEY",
		"ANTHROPIC_API_KEY",
		"CLAUDE_CODE_OAUTH_TOKEN",
	])
		hash.update(process.env[name] ?? "");
	for (const file of host === "codex"
		? ["config.toml", "auth.json", ".credentials.json", "hooks.json"]
		: ["settings.json", ".credentials.json"])
		try {
			hash.update(readFileSync(join(directory, file)));
		} catch {
			hash.update("missing");
		}
	return hash.digest("hex");
}
