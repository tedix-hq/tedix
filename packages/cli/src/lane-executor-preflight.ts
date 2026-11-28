import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { laneChildEnv } from "./lane-child-env";
import { laneCommand } from "./lane-command";
import type { LocalExecutor } from "./lane-routing";
import { openCodeLaneEnv } from "./opencode-lane-env";

const PREFLIGHT_TIMEOUT_MS = 35_000;
const PREFLIGHT_CACHE_MS = 5 * 60_000;
const PREFLIGHT_RETRY_MS = 30_000;

type PreflightExecutor = Extract<
	LocalExecutor,
	"codex" | "claude-code" | "opencode"
>;
type Probe = (
	executor: PreflightExecutor,
	cwd: string,
) => Promise<string | undefined>;

const exitReason = (code: number | null, signal: string | null) =>
	signal ? `stopped by ${signal}` : `exited with code ${code}`;
const diagnostic = (value: unknown) =>
	typeof value === "string"
		? value.replace(/\s+/g, " ").trim().slice(0, 160)
		: "";

async function codexPreflight(cwd: string) {
	const report = await laneCommand(
		"codex",
		["doctor", "--network-only", "--json"],
		{
			cwd,
			env: laneChildEnv(),
			timeout: PREFLIGHT_TIMEOUT_MS,
			killSignal: "SIGKILL",
		},
	);
	if (report.error?.code === "ETIMEDOUT") return "Codex Doctor timed out";
	if (report.error?.code)
		return `Codex Doctor could not run (${report.error.code})`;

	let data: unknown;
	try {
		data = JSON.parse(report.stdout);
	} catch {}
	if (isRecord(data) && (isRecord(data.checks) || Array.isArray(data.checks))) {
		const failed = Object.values(data.checks).find(
			(check) => isRecord(check) && check.status === "fail",
		);
		if (isRecord(failed)) {
			const detail = [diagnostic(failed.id), diagnostic(failed.summary)]
				.filter(Boolean)
				.join(": ");
			return detail || "A Codex network check failed";
		}
		if (report.status === 0) {
			if (data.overallStatus === "ok" || data.overallStatus === "warning")
				return;
			return `Codex Doctor reported ${diagnostic(data.overallStatus) || "an unknown health status"}`;
		}
	}
	return report.status === 0
		? "Codex Doctor did not return a valid network report"
		: `Codex Doctor ${exitReason(report.status, report.signal)}`;
}

function claudeInitFailure(event: Record<string, unknown>) {
	for (const [field, kind, name] of [
		["plugin_errors", "a plugin error", "plugin"],
		["mcp_server_errors", "an MCP configuration error", "name"],
	] as const) {
		const errors = event[field];
		if (Array.isArray(errors) && errors.length) {
			const error = errors[0];
			const detail =
				isRecord(error) &&
				[diagnostic(error[name]), diagnostic(error.type)]
					.filter(Boolean)
					.join(": ");
			return `Claude reported ${kind}${detail ? ` (${detail})` : ""}`;
		}
	}
	// A server that is offline or waits for sign-in is not a broken executor:
	// lane runs reach Tedix through the CLI, and the person's own plugins
	// (data connectors, a Tedix plugin awaiting sign-in) paused every run.
	if (!Array.isArray(event.mcp_servers))
		return "Claude init did not report MCP status";
}

/**
 * The init probe talks to a loopback endpoint, so it cannot see an expired
 * Claude sign-in; every admitted run then failed before its first turn.
 */
async function claudeSignedIn(cwd: string): Promise<string | undefined> {
	const report = await laneCommand("claude", ["auth", "status"], {
		cwd,
		env: laneChildEnv(),
		timeout: 10_000,
		killSignal: "SIGKILL",
	});
	let data: unknown;
	try {
		data = JSON.parse(report.stdout);
	} catch {
		return;
	}
	if (isRecord(data) && data.loggedIn === false)
		return "Claude Code is not signed in; run `claude` and sign in";
}

function claudePreflight(cwd: string): Promise<string | undefined> {
	return new Promise((resolve) => {
		// Claude emits system/init at the start of a turn. Use a loopback model
		// endpoint so the synthetic prompt cannot reach a provider before we stop.
		const child = spawn(
			"claude",
			[
				"-p",
				"--output-format",
				"stream-json",
				"--verbose",
				"--no-session-persistence",
				"Tedix executor pre-flight",
			],
			{
				cwd,
				env: {
					...laneChildEnv(),
					ANTHROPIC_BASE_URL: "http://127.0.0.1:1",
					ANTHROPIC_AUTH_TOKEN: "tedix-preflight",
					ANTHROPIC_API_KEY: "tedix-preflight",
					NO_PROXY: [process.env.NO_PROXY, "127.0.0.1"]
						.filter(Boolean)
						.join(","),
					CLAUDE_CODE_USE_BEDROCK: "0",
					CLAUDE_CODE_USE_VERTEX: "0",
					CLAUDE_CODE_USE_FOUNDRY: "0",
				},
				stdio: ["ignore", "pipe", "ignore"],
			},
		);
		const lines = createInterface({ input: child.stdout });
		let result: { reason?: string } | undefined;
		let kill: ReturnType<typeof setTimeout> | undefined;
		const finish = (reason?: string) => {
			if (result) return;
			result = { reason };
			child.kill();
			kill = setTimeout(() => child.kill("SIGKILL"), 2_000);
		};
		const timeout = setTimeout(
			() => finish("Claude init timed out"),
			PREFLIGHT_TIMEOUT_MS,
		);
		lines.on("line", (line) => {
			let event: unknown;
			try {
				event = JSON.parse(line);
			} catch {
				return;
			}
			if (
				isRecord(event) &&
				event.type === "system" &&
				event.subtype === "init"
			)
				finish(claudeInitFailure(event));
		});
		child.once("error", (error: NodeJS.ErrnoException) => {
			result ??= {
				reason: `Claude init could not run (${error.code ?? "spawn error"})`,
			};
		});
		child.once("close", (code, signal) => {
			clearTimeout(timeout);
			clearTimeout(kill);
			lines.close();
			resolve(
				result
					? result.reason
					: `Claude ${exitReason(code, signal)} before reporting init`,
			);
		});
	});
}

/**
 * OpenCode sends an empty gateway credential when its config names a token
 * that nothing supplies; every model call is then refused.
 */
export function openCodePreflight(
	env = process.env,
	laneEnv: typeof openCodeLaneEnv = openCodeLaneEnv,
) {
	const dir = join(
		env.XDG_CONFIG_HOME || join(homedir(), ".config"),
		"opencode",
	);
	const needsToken = ["opencode.jsonc", "opencode.json"].some((name) => {
		try {
			return readFileSync(join(dir, name), "utf8").includes(
				"{env:CF_AI_GATEWAY_TOKEN}",
			);
		} catch {
			return false;
		}
	});
	if (!needsToken) return;
	try {
		if (laneEnv(env).CF_AI_GATEWAY_TOKEN) return;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
	return "OpenCode config needs CF_AI_GATEWAY_TOKEN, but neither the environment nor the Keychain item CF_AI_GATEWAY_TOKEN supplies it";
}

export function cachedExecutorPreflight(
	cwd: string,
	onFailure: (executor: PreflightExecutor, reason: string) => void,
	probe: Probe = (executor, cwd) =>
		executor === "codex"
			? codexPreflight(cwd)
			: executor === "opencode"
				? Promise.resolve(openCodePreflight())
				: claudeSignedIn(cwd).then(
						async (signedOut) => signedOut ?? (await claudePreflight(cwd)),
					),
) {
	const cache = new Map<
		PreflightExecutor,
		{
			nextAt: number;
			failures: number;
			reason?: string;
		}
	>();
	const pending = new Map<PreflightExecutor, Promise<string | undefined>>();
	return async (executor: LocalExecutor) => {
		if (
			executor !== "codex" &&
			executor !== "claude-code" &&
			executor !== "opencode"
		)
			return;
		const prior = cache.get(executor);
		if (prior && Date.now() < prior.nextAt) return prior.reason;
		const running = pending.get(executor);
		if (running) return running;
		const checked = Promise.resolve()
			.then(() => probe(executor, cwd))
			.catch(() => "Could not run executor pre-flight")
			.then((reason) => {
				const failures = reason ? (prior?.failures ?? 0) + 1 : 0;
				const delay = failures
					? Math.min(
							PREFLIGHT_CACHE_MS,
							PREFLIGHT_RETRY_MS * 2 ** Math.min(failures - 1, 4),
						)
					: PREFLIGHT_CACHE_MS;
				cache.set(executor, { nextAt: Date.now() + delay, failures, reason });
				if (reason && failures === 1) onFailure(executor, reason);
				return reason;
			})
			.finally(() => pending.delete(executor));
		pending.set(executor, checked);
		return checked;
	};
}
