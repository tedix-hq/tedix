import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CONNECT_URL } from "./cli-profiles";
import { codexConnection } from "./codex-account";
import { checkDevinConnection } from "./devin-connection";
import type { Harness } from "./harness-target";
import type { RunEventSource } from "./run-events";
import { run, type RunOptions, type RunResult } from "./shell";
import { T3_DESKTOP_SPEC } from "./t3-target";
import {
	antigravityConnection,
	claudePluginConnection,
	type Connection,
	cursorConnection,
	opencodeConnection,
} from "./tool-connection";

/** How long OpenCode 2 gets to load its plugins and reach their servers. */
const OPENCODE_LOAD_MS = 8_000;

/** Whether OpenCode's own settings name the Tedix plugin. */
function openCodeHasTedix(): boolean {
	const folder = join(
		process.env.XDG_CONFIG_HOME || join(homedir(), ".config"),
		"opencode",
	);
	return ["opencode.jsonc", "opencode.json"].some((file) => {
		try {
			return readFileSync(join(folder, file), "utf8").includes("tedix");
		} catch {
			return false;
		}
	});
}

/**
 * What `opencode mcp list` says. OpenCode 2 answers before it has loaded the
 * Tedix plugin, so this asks one private server until the plugin is there.
 * The server ends with this call, and also when the app quits.
 */
export async function listOpenCodeConnections(
	command: string,
	options: Pick<RunOptions, "onStart" | "timeoutMs">,
): Promise<RunResult> {
	const version = await run(command, ["--version"], options);
	if (!version.ok) return version;
	if (/^(?:opencode\s+)?v?1\.\d+\.\d+\b/i.test(version.output.trim()))
		return run(command, ["mcp", "list"], options);
	const closed = new AbortController();
	const env = { OPENCODE_PASSWORD: randomUUID() };
	// Without the plugin there is nothing to wait for.
	const expected = openCodeHasTedix();
	const address = Promise.withResolvers<string | undefined>();
	const server = run(command, ["serve", "--stdio", "--port", "0"], {
		env,
		keepStdin: true,
		signal: closed.signal,
		onLine: (line) => {
			const url = /"url":"(http:[^"]+)"/.exec(line)?.[1];
			if (url) address.resolve(url);
		},
	});
	void server.then(() => address.resolve(undefined));
	options.onStart?.(() => closed.abort());
	const timer = setTimeout(() => closed.abort(), OPENCODE_LOAD_MS);
	try {
		const url = await address.promise;
		if (!url) return { ...(await server), ok: false };
		let list: RunResult;
		do {
			list = await run(command, ["mcp", "list", "--server", url], {
				env,
				timeoutMs: OPENCODE_LOAD_MS,
			});
			if (
				!expected ||
				!list.ok ||
				!/^No MCP servers|\btedix\s+pending/m.test(list.output)
			)
				break;
			await delay(300);
		} while (!closed.signal.aborted);
		return list;
	} finally {
		clearTimeout(timer);
		closed.abort();
	}
}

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
	/** Set when Tedix Cloud can follow the tool's runs over its own address. */
	runEvents?: RunEventSource;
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
			const result = await listOpenCodeConnections(command, {
				timeoutMs: 10_000,
			});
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
		runEvents: T3_DESKTOP_SPEC.runEvents,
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
