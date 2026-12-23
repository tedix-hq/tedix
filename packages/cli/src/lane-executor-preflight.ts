import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { parse } from "jsonc-parser";
import { agentTraits } from "./agent-traits";
import { opencodeConfigFile } from "./opencode-config";
import { laneChildEnv } from "./lane-child-env";
import { laneCommand } from "./lane-command";
import type { LocalExecutor } from "./lane-routing";
import { openCodeLaneEnv } from "./opencode-lane-env";

const PREFLIGHT_TIMEOUT_MS = 35_000;
const PREFLIGHT_SECOND_TIMEOUT_MS = 90_000;
const PREFLIGHT_CACHE_MS = 5 * 60_000;
const PREFLIGHT_RETRY_MS = 30_000;
const CLAUDE_INIT_TIMEOUT = "Claude init timed out";

type PreflightExecutor = LocalExecutor;
type DoctorOutput = { stdout: string; stderr: string };
export type ScheduleInitDeadline = (
	expire: () => void,
	timeoutMs: number,
) => ReturnType<typeof setTimeout>;
type Probe = (
	executor: PreflightExecutor,
	cwd: string,
	model?: string,
) => Promise<string | undefined>;

const exitReason = (code: number | null, signal: string | null) =>
	signal ? `stopped by ${signal}` : `exited with code ${code}`;
const diagnostic = (value: unknown) =>
	typeof value === "string"
		? value.replace(/\s+/g, " ").trim().slice(0, 160)
		: "";

async function codexPreflight(
	cwd: string,
	timeout: number,
	onInvalidReport: (output: DoctorOutput) => void,
): Promise<{ reason: string; retry?: true } | undefined> {
	const report = await laneCommand(
		"codex",
		["doctor", "--network-only", "--json"],
		{
			cwd,
			env: laneChildEnv(),
			timeout,
			killSignal: "SIGKILL",
		},
	);
	if (report.error?.code === "ETIMEDOUT")
		return { reason: "Codex Doctor timed out", retry: true };
	if (report.error?.code)
		return { reason: `Codex Doctor could not run (${report.error.code})` };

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
			return { reason: detail || "A Codex network check failed" };
		}
		if (report.status === 0) {
			if (data.overallStatus === "ok" || data.overallStatus === "warning")
				return;
			return {
				reason: `Codex Doctor reported ${diagnostic(data.overallStatus) || "an unknown health status"}`,
			};
		}
		return {
			reason: `Codex Doctor ${exitReason(report.status, report.signal)}`,
		};
	}
	onInvalidReport({ stdout: report.stdout, stderr: report.stderr });
	return {
		reason:
			report.status === 0
				? "Codex Doctor did not return a valid network report"
				: `Codex Doctor ${exitReason(report.status, report.signal)}`,
		retry: true,
	};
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

function claudePreflight(
	cwd: string,
	timeoutMs: number,
	scheduleInitDeadline: ScheduleInitDeadline,
): Promise<string | undefined> {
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
		const timeout = scheduleInitDeadline(
			() => finish(CLAUDE_INIT_TIMEOUT),
			timeoutMs,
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
 * The configured provider may require a gateway token for its requests.
 */
export function openCodePreflight(
	env = process.env,
	laneEnv: typeof openCodeLaneEnv = openCodeLaneEnv,
	model?: string,
) {
	const file = opencodeConfigFile(env);
	let config: unknown;
	try {
		config = parse(readFileSync(file, "utf8"), [], {
			allowTrailingComma: true,
		});
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
		throw error;
	}
	if (!isRecord(config)) return;
	const provider = (
		model ?? (typeof config.model === "string" ? config.model : undefined)
	)?.split("/")[0];
	const settings = [config.provider, config.providers].map((providers) =>
		provider && isRecord(providers) ? providers[provider] : providers,
	);
	const needsToken = JSON.stringify(settings).includes(
		"{env:CF_AI_GATEWAY_TOKEN}",
	);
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
	probe?: Probe,
	onInvalidDoctorReport: (output: DoctorOutput) => void = () => {},
	scheduleInitDeadline: ScheduleInitDeadline = setTimeout,
) {
	const check: Probe =
		probe ??
		(async (executor, cwd, model) => {
			const kind = agentTraits(executor).localPreflight;
			if (kind === "codex-doctor") {
				const first = await codexPreflight(
					cwd,
					PREFLIGHT_TIMEOUT_MS,
					onInvalidDoctorReport,
				);
				if (!first?.retry) return first?.reason;
				return (
					await codexPreflight(
						cwd,
						PREFLIGHT_SECOND_TIMEOUT_MS,
						onInvalidDoctorReport,
					)
				)?.reason;
			}
			if (kind === "opencode-config")
				return openCodePreflight(process.env, openCodeLaneEnv, model);
			const signedOut = await claudeSignedIn(cwd);
			if (signedOut) return signedOut;
			const reason = await claudePreflight(
				cwd,
				PREFLIGHT_TIMEOUT_MS,
				scheduleInitDeadline,
			);
			return reason === CLAUDE_INIT_TIMEOUT
				? claudePreflight(
						cwd,
						PREFLIGHT_SECOND_TIMEOUT_MS,
						scheduleInitDeadline,
					)
				: reason;
		});
	const cache = new Map<
		string,
		{
			nextAt: number;
			failures: number;
			reason?: string;
		}
	>();
	const pending = new Map<string, Promise<string | undefined>>();
	return async (executor: LocalExecutor, model?: string) => {
		const traits = agentTraits(executor);
		if (!traits.localPreflight) return;
		const key = traits.preflightPerModel
			? executor + "/" + (model ?? "")
			: executor;
		const prior = cache.get(key);
		if (prior && Date.now() < prior.nextAt) return prior.reason;
		const running = pending.get(key);
		if (running) return running;
		const checked = Promise.resolve()
			.then(() => check(executor, cwd, model))
			.catch(() => "Could not run executor pre-flight")
			.then((reason) => {
				const failures = reason ? (prior?.failures ?? 0) + 1 : 0;
				const delay = failures
					? Math.min(
							PREFLIGHT_CACHE_MS,
							PREFLIGHT_RETRY_MS * 2 ** Math.min(failures - 1, 4),
						)
					: PREFLIGHT_CACHE_MS;
				cache.set(key, { nextAt: Date.now() + delay, failures, reason });
				if (reason && failures === 1) onFailure(executor, reason);
				return reason;
			})
			.finally(() => pending.delete(key));
		pending.set(key, checked);
		return checked;
	};
}
