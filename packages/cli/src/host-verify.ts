import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentHost } from "./agent-host-setup-args";
import { antigravityCommand } from "./antigravity-config";
import { codexSetup } from "./codex-host-setup";
import { credentialDirectory } from "./credential-store";
import { cursorCommand } from "./cursor-config";
import { devinConfigDirectory } from "./devin-config";
import {
	asRecord,
	profileAccount,
	profileRead,
	records,
} from "./host-profile-read";
import {
	hostStatus,
	proofFingerprint,
	proofPath,
	type AgentHostStatus,
	type HostCommandRunner,
} from "./host-setup-reads";
import { laneChildEnv } from "./lane-child-env";
import localExecutorModels from "./local-executor-models.json";

/**
 * Claude Code loads one connection per address. A claude.ai Tedix connector
 * can replace the plugin's connection in a headless run; check the active
 * connection and report the account it actually returns.
 */
const CLAUDE_TEDIX_SERVERS = {
	"plugin:tedix:tedix": "mcp__plugin_tedix_tedix",
	"claude.ai tedix": "mcp__claude_ai_tedix",
} as const;
/** Claude Code keeps the connector's capitals (mcp__claude_ai_Tedix__code), so compare tool names lowercased. */
const CLAUDE_PROFILE_TOOLS = Object.values(CLAUDE_TEDIX_SERVERS).map(
	(prefix) => `${prefix}__get_profile`,
);
/** Both spellings for --allowedTools, which may match names exactly. */
const CLAUDE_ALLOWED_PROFILE_TOOLS = [
	...CLAUDE_PROFILE_TOOLS,
	"mcp__claude_ai_Tedix__get_profile",
];

type ClaudeSetupRead = {
	loaded: boolean;
	hasCode: boolean;
	called: boolean;
	account?: string;
	failed: boolean;
};

/** What a background Claude Code run showed. Host tool results only, never the model's claim. */
export function claudeSetupRead(output: string): ClaudeSetupRead {
	const read: ClaudeSetupRead = {
		loaded: false,
		hasCode: false,
		called: false,
		failed: false,
	};
	const calls = new Set<string>();
	for (const line of output.split(/\r?\n/)) {
		try {
			const event = asRecord(JSON.parse(line));
			if (event?.type === "system" && event.subtype === "init") {
				const connected = records(event.mcp_servers)
					.filter((server) => server.status === "connected")
					.map((server) => String(server.name).toLowerCase());
				const tools = Array.isArray(event.tools)
					? event.tools.map((tool) => String(tool).toLowerCase())
					: [];
				for (const [name, prefix] of Object.entries(CLAUDE_TEDIX_SERVERS)) {
					if (!connected.includes(name)) continue;
					read.loaded = true;
					if (tools.includes(`${prefix}__code`)) read.hasCode = true;
				}
			}
			for (const block of records(asRecord(event?.message)?.content)) {
				if (
					event?.type === "assistant" &&
					block.type === "tool_use" &&
					CLAUDE_PROFILE_TOOLS.includes(String(block.name).toLowerCase()) &&
					typeof block.id === "string"
				) {
					calls.add(block.id);
					read.called = true;
				}
				if (
					event?.type === "user" &&
					block.type === "tool_result" &&
					typeof block.tool_use_id === "string" &&
					calls.has(block.tool_use_id)
				) {
					if (block.is_error !== true && profileRead(block.content))
						read.account = profileAccount(block.content) ?? "your account";
					else read.failed = true;
				}
			}
		} catch {
			/* Not a host event. */
		}
	}
	return read;
}

/** Checks a read inside the host; returns the Tedix account it read, when known. */
export async function verifyHost(
	host: AgentHost,
	run: HostCommandRunner,
): Promise<string | undefined> {
	let account: string | undefined;
	rmSync(proofPath(host), { force: true });
	const status = await hostStatus(host, run);
	if (!status.installed || !status.enabled)
		throw new Error(`Enable the Tedix plugin in ${host}, then check again.`);
	if (status.account !== "signed-in")
		throw new Error(
			`Sign in to your ${host === "codex" ? "Codex" : "Claude Code"} account, then check again.`,
		);
	if (host === "codex")
		await codexSetup(true, (found) => {
			account = found;
		});
	else {
		const result = run(host, [
			"-p",
			"Call the available Tedix get_profile tool with {} once to check the Tedix sign-in. It may be provided by the plugin or the claude.ai connector; use the tool name actually loaded in this run. Do not use other tools, change anything, or request consent. Stop after that read.",
			"--output-format",
			"stream-json",
			"--verbose",
			"--max-turns",
			"2",
			"--tools",
			"",
			"--allowedTools",
			CLAUDE_ALLOWED_PROFILE_TOOLS.join(","),
		]);
		const read = claudeSetupRead(result.stdout);
		if (!read.loaded)
			throw new Error(
				"Claude Code did not load a connected Tedix plugin or claude.ai connector. Check the active Tedix connection in Claude, then check again.",
			);
		if (!read.hasCode)
			throw new Error(
				"Claude Code connected to Tedix but did not load the code tool. Start a new Claude Code session, then check again.",
			);
		if (!read.account)
			throw new Error(
				read.failed
					? "Claude Code's Tedix sign-in did not work. Choose Connect to sign in to Tedix again."
					: "Claude Code did not read your Tedix profile. Check again in a moment.",
			);
		account = read.account;
	}
	const at = new Date().toISOString();
	mkdirSync(credentialDirectory(), { recursive: true, mode: 0o700 });
	writeFileSync(
		proofPath(host),
		JSON.stringify({ at, fingerprint: proofFingerprint(host, status) }),
		{ mode: 0o600 },
	);
	return account;
}

export function devinStatus(): AgentHostStatus {
	const directory = devinConfigDirectory();
	const found =
		existsSync(directory) ||
		spawnSync("devin", ["--version"], { stdio: "ignore", timeout: 20_000 })
			.status === 0;
	let installed = false;
	try {
		const config = JSON.parse(
			readFileSync(join(directory, "mcp_config.json"), "utf8"),
		) as { mcpServers?: Record<string, unknown> };
		installed = Boolean(config.mcpServers?.tedix);
	} catch {
		/* No settings file yet, or one this command cannot read. */
	}
	const auth = found
		? spawnSync("devin", ["auth", "status"], {
				encoding: "utf8",
				timeout: 20_000,
			})
		: undefined;
	const output = `${auth?.stdout ?? ""}\n${auth?.stderr ?? ""}`;
	const account = /not (?:logged|signed) in/i.test(output)
		? "signed-out"
		: auth?.status === 0 && /logged in/i.test(output)
			? "signed-in"
			: "unknown";
	return { host: "devin", found, installed, account };
}

/** What a Cursor agent turn showed: a Tedix profile read inside its stream-json output. */
export function cursorSetupRead(output: string): {
	called: boolean;
	account?: string;
	failed: boolean;
} {
	const read = { called: false, failed: false } as {
		called: boolean;
		account?: string;
		failed: boolean;
	};
	for (const line of output.split(/\r?\n/)) {
		try {
			const event = asRecord(JSON.parse(line));
			if (!event) continue;
			if (event.type === "tool_call") {
				const toolCall = asRecord(event.tool_call);
				const mcpArgs = asRecord(asRecord(toolCall?.mcpToolCall)?.args);
				const name =
					mcpArgs?.toolName ??
					mcpArgs?.name ??
					asRecord(toolCall?.function)?.name;
				if (typeof name === "string" && name.endsWith("get_profile"))
					read.called = true;
			}
			if (event.is_error === true || event.type === "error") read.failed = true;
			for (const key of [
				"content",
				"message",
				"result",
				"text",
				"structuredContent",
			]) {
				const found = profileAccount(event[key]);
				if (found) read.account = found;
			}
		} catch {
			/* Not a host event. */
		}
	}
	return read;
}

/**
 * Verify a Tedix read inside Cursor: one headless agent turn that calls the
 * connected get_profile tool. Cursor has no token file to read the account
 * from, so the tool result itself names it.
 */
export function verifyCursor(): string | undefined {
	const binary = cursorCommand();
	if (!binary)
		throw new Error(
			"Cursor's agent CLI was not found; install Cursor or its `agent` command, then check again.",
		);
	const result = spawnSync(
		binary,
		[
			"-p",
			"Call the Tedix get_profile tool once to check the Tedix sign-in, using the tool name actually loaded in this session. Do not use other tools, change anything, or request consent. Stop after that read.",
			"--output-format",
			"stream-json",
			"--workspace",
			homedir(),
			"--trust",
		],
		{
			cwd: homedir(),
			encoding: "utf8",
			// The desktop Check connection call gives the whole verify 150s.
			timeout: 120_000,
			stdio: ["ignore", "pipe", "pipe"],
			env: {
				...process.env,
				TEDIX_AGENT_SESSION: undefined,
				TEDIX_EXTERNAL_AGENT: undefined,
			},
		},
	);
	const read = cursorSetupRead(
		`${result.stdout ?? ""}\n${result.stderr ?? ""}`,
	);
	if (!read.called)
		throw new Error(
			"Cursor did not call the Tedix get_profile tool. Check the Tedix connection in Cursor's MCP settings, then check again.",
		);
	if (!read.account)
		throw new Error(
			read.failed
				? "Cursor's Tedix sign-in did not work. Connect to Tedix again in Cursor's MCP settings."
				: "Cursor did not read your Tedix profile. Check again in a moment.",
		);
	return read.account;
}

export function verifyAntigravity(): string | undefined {
	const binary = antigravityCommand();
	if (!binary)
		throw new Error("Antigravity CLI not found; install agy, then check again");
	const result = spawnSync(
		binary,
		[
			"-p",
			"Call the Tedix get_profile tool once to check the Tedix sign-in, using the tool name loaded in this session. Do not use other tools, change anything, or request consent. Stop after that read.",
			"--model",
			localExecutorModels.antigravity,
			"--output-format",
			"stream-json",
		],
		{
			cwd: homedir(),
			env: laneChildEnv(),
			encoding: "utf8",
			timeout: 120_000,
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	let account: string | undefined;
	let success = false;
	for (const line of (result.stdout ?? "").split(/\r?\n/)) {
		try {
			const event = JSON.parse(line);
			if (event.event === "result")
				success = event.result?.status === "SUCCESS";
			if (
				event.event === "step_update" &&
				event.step_update?.step_type === "tool"
			) {
				const info = event.step_update.tool_info;
				if (
					info &&
					!info.error &&
					JSON.stringify(info).includes("get_profile")
				) {
					const payload =
						typeof info.output === "string"
							? JSON.parse(info.output)
							: info.output;
					const output = asRecord(payload);
					account ??=
						profileAccount(output?.structuredContent) ??
						profileAccount(output?.content) ??
						profileAccount(payload);
				}
			}
		} catch {}
	}
	if (result.status !== 0 || !success || !account)
		throw new Error(
			"Antigravity could not read your Tedix profile. Open Antigravity and connect Tedix in MCP settings, then check again.",
		);
	return account;
}
