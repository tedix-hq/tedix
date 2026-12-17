import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { TEDIX_DEVIN_OAUTH_CLIENT_ID } from "@tedix/auth/oauth-client-registration";
import { app, nativeImage } from "electron";
import { CONNECT_URL } from "./cli-profiles";
import { codexAccount, codexConnection } from "./codex-account";
import { checkDevinConnection } from "./devin-connection";
import {
	desktopAppPath,
	type DesktopApp,
	type Harness,
	harnessPath,
	harnessTarget,
	locateDesktopApps,
} from "./harness-target";
import { log } from "./log";
import type { AgentStatus } from "./setup-routing-status";
import { cancelled, must, steps, stops, tedix } from "./setup-runtime";
import {
	grantIdentity,
	localSignIns,
	loginIdentity,
	organization,
	scopeArgs,
	serverGrants,
	signedIn,
} from "./setup-sign-ins";
import { configDir, run } from "./shell";
import { T3_DESKTOP_SPEC } from "./t3-target";

import {
	agentGrant,
	checkedTedixAccount,
	claudeAiConnection,
	claudePluginConnection,
	duplicateClaudeConnection,
	type AgentGrant,
	type Connection,
	cursorConnection,
	antigravityConnection,
	opencodeConnection,
	recentConnectionCheck,
	toolConnection,
	type VerificationTarget,
	type VerifiedConnection,
} from "./tool-connection";

/**
 * One coding tool the checklist knows. Adding a tool is one entry here.
 * `status` is the name `tedix setup agents --status --json` reports it under
 * and `add` the flag that adds Tedix to it. `connection` asks the tool itself
 * whether its Tedix connection is signed in, `signIn` is the tool's own
 * command that signs it in through the browser, and `signInSay` says what
 * happens instead when that only works on the tool's own screen.
 */
export interface Tool {
	id: Harness;
	name: string;
	binary: string;
	folder: string;
	executor: string;
	status?: string;
	add?: string;
	/** Tedix can also be there from the tool's own plugin list; true when it is. */
	hasTedix?: (command: string) => Promise<boolean>;
	connection?: (command: string) => Promise<Connection>;
	signIn?: string[];
	/** True when this version of the tool has the `signIn` command. */
	signInWorks?: (command: string) => Promise<boolean>;
	signInSay?: string;
	say?: string;
	/** The tool's own sign-in to its account, through the browser. */
	accountSignIn?: string[];
	/**
	 * Its Mac app and its standalone command each keep their own Tedix
	 * sign-in. The other tools share one between both.
	 */
	separateSignIns?: boolean;
}
const home = homedir();
/**
 * The Codex login command looks in MCP settings. Pass the plugin's server
 * name and address to that command without changing the user's settings.
 */
const CODEX_TEDIX = ["-c", `mcp_servers.tedix.url="${CONNECT_URL}"`];
export const TOOLS: Tool[] = [
	{
		id: "claude",
		name: "Claude Code",
		binary: "claude",
		folder: join(home, ".claude"),
		executor: "claude-code",
		status: "claude",
		add: "--claude",
		// The plugin's server is called plugin:tedix:tedix; this checks only it.
		connection: async (command) => {
			const { output } = await run(
				command,
				["mcp", "get", "plugin:tedix:tedix"],
				{ timeoutMs: 45_000 },
			);
			return claudePluginConnection(output);
		},
		signIn: ["mcp", "login", "plugin:tedix:tedix"],
		accountSignIn: ["auth", "login"],
		signInWorks: async (command) =>
			(await run(command, ["mcp", "login", "--help"], { timeoutMs: 20_000 }))
				.ok,
		signInSay:
			"In Claude, open Code, type /mcp, select Tedix and choose Authenticate.",
	},
	{
		id: "codex",
		name: "Codex",
		binary: "codex",
		folder: process.env.CODEX_HOME || join(home, ".codex"),
		executor: "codex",
		status: "codex",
		add: "--codex",
		connection: codexConnection,
		signIn: ["mcp", "login", "tedix", ...CODEX_TEDIX],
		accountSignIn: ["login"],
		signInSay: "Codex asks you to sign in to Tedix the first time you use it.",
	},
	{
		id: "devin",
		name: "Devin",
		binary: "devin",
		folder: join(home, ".config", "devin"),
		executor: "devin",
		status: "devin",
		add: "--devin",
		hasTedix: async (command) => {
			const { output } = await run(command, ["mcp", "list", "--json"], {
				timeoutMs: 45_000,
			});
			try {
				return (JSON.parse(output) as { name?: string }[]).some(
					(server) => server.name === "tedix",
				);
			} catch {
				return false;
			}
		},
		// Devin lists Tedix whether or not it is signed in; only starting its
		// connection says which. Without this the row trusted a day-old check.
		connection: (command) =>
			checkDevinConnection(command, CONNECT_URL, () => {}),
		signIn: ["mcp", "login", "tedix"],
		accountSignIn: ["auth", "login"],
	},
	{
		id: "opencode",
		name: "OpenCode",
		binary: "opencode",
		folder: join(home, ".config", "opencode"),
		executor: "opencode",
		status: "opencode",
		add: "--opencode",
		connection: async (command) => {
			const result = await run(command, ["mcp", "list"], { timeoutMs: 10_000 });
			return result.ok ? opencodeConnection(result.output) : "unknown";
		},
		signIn: ["mcp", "auth", "tedix"],
		separateSignIns: true,
	},
	{
		id: "cursor",
		name: "Cursor",
		binary: "agent",
		folder: join(home, ".cursor"),
		executor: "cursor",
		status: "cursor",
		add: "--cursor",
		connection: async (command) => {
			const result = await run(command, ["mcp", "list"], { timeoutMs: 10_000 });
			return result.ok ? cursorConnection(result.output) : "unknown";
		},
		signIn: ["mcp", "login", "tedix"],
		accountSignIn: ["login"],
		signInWorks: async (command) =>
			(await run(command, ["mcp", "login", "--help"], { timeoutMs: 20_000 }))
				.ok,
	},
	{
		id: "t3",
		name: T3_DESKTOP_SPEC.name,
		binary: T3_DESKTOP_SPEC.binary,
		folder: T3_DESKTOP_SPEC.folder,
		executor: "t3",
		status: "t3",
		add: "--t3",
		say: T3_DESKTOP_SPEC.say,
		signInSay: T3_DESKTOP_SPEC.signInSay,
	},
	{
		id: "antigravity",
		name: "Antigravity",
		binary: "agy",
		folder: join(home, ".gemini", "config"),
		executor: "antigravity",
		status: "antigravity",
		add: "--antigravity",
		connection: async (command) => {
			const result = await run(command, ["mcp", "list"], { timeoutMs: 10_000 });
			return result.ok ? antigravityConnection(result.output) : "unknown";
		},
		say: "Connect Tedix in Antigravity’s MCP settings, then choose Check connection.",
		signInSay:
			"Open Antigravity, select Tedix in MCP settings and connect it. Sign in to your Google account in Antigravity if asked.",
	},
];

export class SetupListError extends Error {
	constructor(tool: string) {
		super(
			`Could not read ${tool}'s plugin list. Update ${tool} and try again.`,
		);
	}
}

function readSetupList<Entry extends { name: string }>(
	output: string,
	tool: string,
	key?: "marketplaces",
): Entry[] {
	let response: unknown;
	try {
		response = JSON.parse(output);
	} catch {
		throw new SetupListError(tool);
	}
	const entries = key
		? (response as { marketplaces?: unknown } | null)?.[key]
		: response;
	if (
		!Array.isArray(entries) ||
		!entries.every((entry) => typeof entry?.name === "string")
	) {
		throw new SetupListError(tool);
	}
	return entries;
}

export async function installDesktopPlugin(
	host: "claude" | "codex",
	command: string,
	options: Parameters<typeof run>[2],
): Promise<void> {
	const directory = app.isPackaged
		? join(process.resourcesPath, "tedix-plugin", host)
		: join(app.getAppPath(), "out", "tedix-plugin", host);
	const marketplace = host === "codex" ? "tedix-repo" : "tedix";
	const output = await must(
		run(command, ["plugin", "marketplace", "list", "--json"], {
			timeoutMs: 30_000,
		}),
	);
	const entries = readSetupList<{
		name: string;
		marketplaceSource?: { sourceType?: string; source?: string };
		source?: string;
		path?: string;
	}>(
		output,
		host === "codex" ? "Codex" : "Claude Code",
		host === "codex" ? "marketplaces" : undefined,
	);
	const existing = entries.find((entry) => entry.name === marketplace);
	if (existing) {
		const source =
			host === "codex"
				? existing.marketplaceSource?.sourceType === "local" &&
					existing.marketplaceSource.source
				: existing.source === "directory" && existing.path;
		if (typeof source !== "string" || resolve(source) !== directory)
			throw new Error(
				"A different Tedix plugin source is configured. Review it in the app before trying again.",
			);
	} else {
		await must(
			run(command, ["plugin", "marketplace", "add", directory], options),
		);
	}
	const plugin = `tedix@${marketplace}`;
	const install =
		host === "codex"
			? ["plugin", "add", plugin]
			: ["plugin", "install", plugin, "--scope", "user"];
	await must(run(command, install, options));
}

async function hasDevinConnection(command: string): Promise<boolean> {
	const output = await must(
		run(command, ["mcp", "list", "--json"], { timeoutMs: 45_000 }),
	);
	const servers = readSetupList<{
		name: string;
		enabled: boolean;
		url?: string;
	}>(output, "Devin");
	const existing = servers.find((server) => server.name === "tedix");
	if (existing) {
		if (existing.url !== CONNECT_URL || !existing.enabled)
			throw new Error(
				"Devin already has a different or disabled Tedix connection. Review it in Devin.",
			);
		return true;
	}
	return false;
}

export async function prepareDevinConnection(command: string): Promise<void> {
	if (await hasDevinConnection(command)) return;
	await must(
		run(
			command,
			[
				"mcp",
				"add",
				"--scope",
				"user",
				"--oauth-client-id",
				TEDIX_DEVIN_OAUTH_CLIENT_ID,
				"tedix",
				CONNECT_URL,
			],
			{ timeoutMs: 45_000 },
		),
	);
}

export async function checkOpenCode(
	command: string,
	key: string,
): Promise<Connection> {
	// OpenCode 2 can answer before its background service has loaded plugins.
	for (let attempt = 0; attempt < 4 && !cancelled.has(key); attempt++) {
		const result = await run(command, ["mcp", "list"], {
			onStart: (stop) => {
				stops[key] = stop;
			},
			timeoutMs: 30_000,
		});
		if (!result.ok) return "unknown";
		if (result.output.trim() !== "No MCP servers configured")
			return opencodeConnection(result.output);
		if (attempt < 3) await new Promise((resolve) => setTimeout(resolve, 1000));
	}
	return "unknown";
}

export interface ToolRow {
	id: string;
	name: string;
	executor: string;
	/** `found`: its command works. `no-command`: only its settings folder is there. */
	found: "found" | "no-command" | "absent";
	/**
	 * Whether Tedix is added to it. `unknown`: it could not be checked and
	 * `note` says why. `unsupported`: Tedix cannot be added to this tool yet.
	 */
	tedix: "added" | "missing" | "unknown" | "unsupported" | "checking";
	/** The version of Tedix in the tool, when the tool reports one. */
	version: string;
	/** False when Tedix is added but switched off in the tool. */
	enabled: boolean;
	/** Whether the tool's own connection to Tedix is signed in. */
	connection: Connection | "checking";
	account: Connection;
	/** Last profile read from this agent's Tedix connection, when available. */
	tedixAccount?: string;
	grant?: AgentGrant;
	grantUnavailable?: boolean;
	duplicateConnection?: boolean;
	desktop: boolean;
	/** Both versions can be installed, but setup uses the desktop app's executable. */
	bothInstalled: boolean;
	readVerified: boolean;
	/** "none": the installed Tedix plugin has no hooks (the published one). */
	hookTrust: "trusted" | "untrusted" | "unknown" | "none";
	/** Tedix's plugin came from the published marketplace, which ships no hooks. */
	publishedPlugin?: boolean;
	/** Tedix can be added to this tool from here. */
	canAdd: boolean;
	/** The tool has a command that signs it in to Tedix through the browser. */
	canSignIn: boolean;
	/** The app can sign the tool in to its own account. */
	canSignInAccount: boolean;
	/** One sentence on what is wrong or what happens next. */
	note: string;
	/** The tool's own words behind `note`, for the copied setup details only. */
	detail?: string;
}

/** What each tool itself said, by tool id. Absent while it is being asked. */
export let toolFacts: Record<
	string,
	{
		command: string;
		version: string;
		hasTedix: boolean;
		connection: Connection;
		tedixAccount?: string;
		providerAccount?: Connection;
		duplicateConnection?: boolean;
		/**
		 * The Claude account's Tedix connector — what chat and Cowork call —
		 * from `claude mcp list`; `absent` when the account has none.
		 */
		coworkConnector?: Connection | "absent";
		signInWorks: boolean;
		/** The standalone command, when Tedix uses the Mac app's own tool. */
		other?: { command: string; version: string; connection?: Connection };
	}
> = {};
/** A recent check for the selected executable and Tedix sign-in. */
const verifiedPath = () => join(configDir(), "desktop-verified.json");
type Verified = Partial<Record<Harness, VerifiedConnection>>;
let verified: Verified | undefined;
// The connection may change outside this app. Never persist its account identity.
export const checkedAccounts: Partial<
	Record<Harness, VerifiedConnection & { account: string }>
> = {};
function readVerified(): Verified {
	if (!verified)
		try {
			const value: unknown = JSON.parse(readFileSync(verifiedPath(), "utf8"));
			verified =
				value && typeof value === "object" && !Array.isArray(value)
					? (value as Verified)
					: {};
		} catch {
			verified = {};
		}
	return verified;
}
export function verificationTarget(
	id: Harness,
	command: string,
): VerificationTarget | undefined {
	const org = organization();
	if (!signedIn || !loginIdentity || !org) return;
	const fact = toolFacts[id];
	return {
		command,
		version: fact?.command === command ? fact.version : "",
		user: loginIdentity,
		org,
	};
}
export function setVerified(id: Harness, target?: VerificationTarget): void {
	delete checkedAccounts[id];
	if (!target && toolFacts[id]) delete toolFacts[id]!.tedixAccount;
	const next = { ...readVerified() };
	if (target) next[id] = { ...target, at: Date.now() };
	else if (!next[id]) return;
	else delete next[id];
	verified = next;
	try {
		const path = verifiedPath();
		const pending = `${path}.${process.pid}.tmp`;
		writeFileSync(pending, JSON.stringify(next), { mode: 0o600 });
		renameSync(pending, path);
	} catch (error) {
		log(`setup: could not save the ${id} check: ${String(error)}`);
	}
}

/** Asks each tool that is here what it knows about its own Tedix connection. */
export async function readToolFacts(): Promise<void> {
	const facts: typeof toolFacts = {};
	await locateDesktopApps();
	await readAppIcons();
	const versionOf = async (command: string) => {
		const version = await run(command, ["--version"], { timeoutMs: 10_000 });
		return version.ok
			? (version.output.match(/(?<![\d.])\d+\.\d+\.\d+(?:-[\w.]+)?\b/)?.[0] ??
					"")
			: "";
	};
	await Promise.all(
		TOOLS.map(async (tool) => {
			const { command, desktop, standalone } = harnessTarget(tool.id);
			if (!command) return;
			const other = desktop ? standalone : undefined;
			const hasTedix = (await tool.hasTedix?.(command)) ?? false;
			const [
				connection,
				signInWorks,
				version,
				providerAccount,
				otherVersion,
				otherConnection,
				connections,
			] = await Promise.all([
				!tool.hasTedix || hasTedix
					? (tool.connection?.(command) ?? ("unknown" as const))
					: ("unknown" as const),
				tool.signInWorks?.(command) ?? true,
				versionOf(command),
				tool.id === "codex"
					? codexAccount(command, Boolean(desktop))
					: undefined,
				other ? versionOf(other) : "",
				other && tool.separateSignIns ? tool.connection?.(other) : undefined,
				tool.id === "claude"
					? run(command, ["mcp", "list"], { timeoutMs: 45_000 })
					: undefined,
			]);
			facts[tool.id] = {
				command,
				hasTedix,
				connection,
				signInWorks,
				providerAccount,
				duplicateConnection: connections?.ok
					? duplicateClaudeConnection(connections.output)
					: undefined,
				coworkConnector:
					tool.id === "claude"
						? connections?.ok
							? claudeAiConnection(connections.output)
							: "unknown"
						: undefined,
				version,
				other: other
					? {
							command: other,
							version: otherVersion,
							connection: otherConnection,
						}
					: undefined,
			};
			if (
				(tool.id === "devin" || tool.id === "opencode") &&
				connection === "signed-in"
			) {
				const profile = await tedix(
					[...scopeArgs(), "setup", "agents", `--${tool.id}`, "--verify"],
					{
						env: { PATH: [dirname(command), harnessPath()].join(delimiter) },
						timeoutMs: 45_000,
					},
				);
				if (profile.ok)
					facts[tool.id]!.tedixAccount = checkedTedixAccount(profile.output);
			}
		}),
	);
	toolFacts = facts;
}

export function toolRows(agentStatus: AgentStatus | undefined): ToolRow[] {
	return TOOLS.map((tool) => {
		const { command, desktop, app, standalone } = harnessTarget(tool.id);
		const found = command
			? "found"
			: app || existsSync(tool.folder)
				? "no-command"
				: "absent";
		const row: ToolRow = {
			id: tool.id,
			name: desktop ?? tool.name,
			executor: tool.executor,
			found,
			tedix: "unknown",
			version: "",
			enabled: true,
			connection: "unknown",
			account: "unknown",
			desktop: Boolean(desktop),
			bothInstalled: Boolean(desktop && standalone),
			readVerified: false,
			hookTrust: "unknown",
			canAdd: false,
			canSignIn: false,
			canSignInAccount: false,
			note: "",
		};
		if (found === "absent") return row;
		if (found === "no-command") {
			row.note = app
				? tool.id === "claude"
					? "Open the Code tab in Claude, then choose Look again."
					: `Open ${app} and check for updates, then choose Look again.`
				: `Install ${tool.name}, then choose Look again.`;
			return row;
		}
		if (!tool.status) {
			row.tedix = "unsupported";
			row.note = tool.say ?? "";
			return row;
		}
		const facts = toolFacts[tool.id];
		if (!agentStatus || !facts || facts.command !== command) {
			row.tedix = "checking";
			row.connection = "checking";
			return row;
		}
		if ("problem" in agentStatus) {
			row.note = agentStatus.problem;
			return row;
		}
		const host = agentStatus.hosts[tool.status];
		row.account =
			facts.providerAccount ??
			(host?.account === "signed-in" || host?.account === "signed-out"
				? host.account
				: "unknown");
		// Devin and OpenCode are checked by reading their own connection state,
		// which every look already does: a signed-in read is that check, so the
		// row needs no extra Check connection press after a sign-in.
		row.readVerified =
			((tool.id === "devin" || tool.id === "opencode") &&
				facts.connection === "signed-in") ||
			recentConnectionCheck(
				readVerified()[tool.id],
				verificationTarget(tool.id, command),
				Date.now(),
			);
		row.canSignInAccount = Boolean(tool.accountSignIn);
		row.hookTrust =
			host?.hookTrust === "trusted" ||
			host?.hookTrust === "untrusted" ||
			host?.hookTrust === "none"
				? host.hookTrust
				: "unknown";
		const source = host?.source;
		row.publishedPlugin =
			typeof source === "object" &&
			source !== null &&
			(source as { marketplace?: unknown }).marketplace === "tedix-plugins";
		if (host?.problem && !facts.hasTedix) {
			row.note = `${tool.name} did not answer when Tedix checked it. Open ${tool.name}, then choose Look again.`;
			row.detail = String(host.problem).split("\n")[0]!.slice(0, 200);
			return row;
		}
		row.tedix =
			host?.installed === true || facts.hasTedix ? "added" : "missing";
		row.canAdd = Boolean(tool.add) && row.tedix === "missing";
		row.canSignIn =
			tool.id === "antigravity" ||
			tool.id === "t3" ||
			(Boolean(tool.signIn) && facts.signInWorks);
		row.note = row.canSignIn ? (tool.say ?? "") : (tool.signInSay ?? "");
		if (row.tedix !== "added") return row;
		row.version = typeof host?.version === "string" ? host.version : "";
		row.enabled = host?.enabled !== false;
		row.connection = toolConnection(
			tool.connection ? facts.connection : undefined,
			tool.id !== "codex" && tool.id !== "claude" && row.readVerified,
		);
		if (!row.enabled) {
			row.note = `Switch the Tedix plugin on in ${tool.name}, then choose Check again.`;
			return row;
		}
		// A tool can keep a stored sign-in that Tedix no longer accepts (Codex
		// lists it as signed in). When the read check says to sign in, the
		// sign-in it has does not work: offer Sign in again.
		if (/sign in/i.test(steps[`verify:${tool.id}`]?.error ?? ""))
			row.connection = "signed-out";
		// A sign-in made with the standalone command does not reach the Mac app.
		if (
			desktop &&
			row.connection !== "signed-in" &&
			facts.other?.connection === "signed-in"
		)
			row.note = `The ${tool.binary} command is signed in to Tedix, but ${desktop} keeps its own sign-in. Choose Connect to sign in ${desktop} too.`;
		const checked = checkedAccounts[tool.id];
		if (tool.id === "devin" || tool.id === "opencode")
			row.tedixAccount =
				row.enabled && row.connection === "signed-in"
					? facts.tedixAccount
					: undefined;
		if (
			tool.id !== "devin" &&
			tool.id !== "opencode" &&
			row.enabled &&
			row.connection === "signed-in" &&
			recentConnectionCheck(
				checked,
				verificationTarget(tool.id, command),
				Date.now(),
			)
		)
			row.tedixAccount = checked?.account;
		row.duplicateConnection =
			row.tedix === "added" && facts.duplicateConnection;
		row.grantUnavailable =
			signedIn &&
			(!serverGrants || grantIdentity !== `${loginIdentity}:${organization()}`);
		if (grantIdentity === `${loginIdentity}:${organization()}` && serverGrants)
			row.grant = agentGrant(
				tool.id,
				serverGrants.filter(
					(grant) =>
						grant.status === "revoked" ||
						grant.selectedTenantIds.includes(organization()),
				),
				(localSignIns[tool.id] ?? [])
					.map((claim) => claim.clientId)
					.filter(Boolean),
			);
		return row;
	});
}

/** The apps' own icons, read once per app path so a moved or updated app shows its new one. */
export const appIcons: Partial<Record<DesktopApp, string>> = {};
const iconPaths: Partial<Record<DesktopApp, string>> = {};
export async function readAppIcons(): Promise<void> {
	for (const name of [
		"claude",
		"chatgpt",
		"t3",
		"cursor",
		"antigravity",
		"devin",
		"opencode",
	] as const) {
		const path = desktopAppPath(name);
		if (!path) {
			delete appIcons[name];
			delete iconPaths[name];
			continue;
		}
		if (iconPaths[name] === path) continue;
		try {
			const image = await nativeImage
				.createThumbnailFromPath(path, { width: 64, height: 64 })
				.catch(() => app.getFileIcon(path, { size: "normal" }));
			if (image.isEmpty()) continue;
			appIcons[name] = image.toDataURL();
			iconPaths[name] = path;
		} catch {
			// Without its icon the row shows a plain one.
		}
	}
}
