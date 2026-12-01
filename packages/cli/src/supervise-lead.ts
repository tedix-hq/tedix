import { antigravityCommand } from "./antigravity-config";
import { spawn } from "node:child_process";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	renameSync,
	writeFileSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import { McpNativeContextSchema } from "@tedix/api-contract/schemas/mcp-native-transport";
import { cliRead, ORGANIZATION_PROBE, type ReadJson } from "./hooks/hook-io";
import { unwrapToolResult } from "./home-payload";
import { loadThreadHost, ThreadHostTurnUnconfirmedError } from "./thread-host";
import { laneChildEnv } from "./lane-child-env";
import { beginFileLock } from "./local-file-lock";
import {
	recordDutyStatus,
	type SupervisorDutyStatus,
} from "./supervise-duty-status";
import {
	laneProcessIdentity,
	waitForLaneProcessIdentity,
} from "./lane-process-recovery";
import {
	dispatcherReporterId,
	supervisorDutyHealth,
	supervisorTaskLaneId,
} from "./dispatcher-health";
import {
	alive,
	configDir,
	protectedResumeReason,
	resumeReceipt,
	supervisorLog,
} from "./supervise-drivers";

const text = z.string().trim().min(1);
const executorSchema = z.object({
	executor: z.enum([
		"devin",
		"codex",
		"claude-code",
		"cursor",
		"antigravity",
		"opencode",
		"thread-host",
	]),
	session: text.regex(/^[a-zA-Z0-9_-]+$/),
});
const configSchema = z.object({
	enabled: z.literal(true),
	intervalMinutes: z.number().finite().positive().default(20),
	workspace: text,
	organization: text,
	cwd: text.refine(isAbsolute, "cwd must be absolute"),
	playbook: text,
	status: text,
	executors: z.array(executorSchema).min(1),
});
export type LeadConfig = z.infer<typeof configSchema>;
type Executor = z.infer<typeof executorSchema>;
export type LeadRun = (
	config: LeadConfig,
	executor: Executor,
	prompt: string,
	onSpawn: (pid: number) => void,
	onExit?: (code: number | null) => void,
) => Promise<boolean>;

export function leadCommand(
	executor: Executor,
	input: string,
	output: string,
): { command: string; args: string[] } {
	const session = executor.session;
	switch (executor.executor) {
		case "devin":
			return {
				command: "devin",
				args: [
					"--cloud",
					"-r",
					session,
					"-p",
					"--prompt-file",
					input,
					"--export",
					output,
				],
			};
		case "codex":
			return {
				command: "codex",
				args: [
					"exec",
					"--skip-git-repo-check",
					"--json",
					"resume",
					session,
					"-",
				],
			};
		case "claude-code":
			return {
				command: "claude",
				args: [
					"-p",
					"--resume",
					session,
					"--output-format",
					"stream-json",
					"--verbose",
				],
			};
		case "opencode":
			return {
				command: "opencode",
				args: ["run", "--session", session, "--format", "json"],
			};
		case "thread-host":
			throw new Error("Thread host Lead runs use the local server");
		case "antigravity":
			return {
				command: antigravityCommand() ?? "agy",
				args: [
					"-p",
					readFileSync(input, "utf8"),
					"--output-format",
					"stream-json",
					"--resume",
					session,
				],
			};
		case "cursor":
			return {
				command: "agent",
				args: [
					"-p",
					"--output-format",
					"stream-json",
					"--resume",
					session,
					"--trust",
				],
			};
	}
}

/** Wait for process exit, not just a session-start receipt, before falling back. */
export function leadRunner(
	env: NodeJS.ProcessEnv,
	read: ReadJson = cliRead,
): LeadRun {
	return async (config, executor, prompt, onSpawn, onExit) => {
		if (protectedResumeReason(config.cwd, env)) return false;
		if (executor.executor === "devin")
			throw new Error(
				"Cloud Lead sessions cannot receive the local agent credential",
			);
		const childEnv = {
			...laneChildEnv(env),
			TEDIX_AGENT_SESSION: `${executor.executor}:${executor.session}`,
			TEDIX_EXTERNAL_AGENT: "true",
		};
		const info = unwrapToolResult(
			await read(
				[
					"--workspace",
					config.workspace,
					"--organization",
					config.organization,
					"mcp",
					"call",
					"tools/call",
					"--params",
					ORGANIZATION_PROBE,
				],
				30_000,
				undefined,
				{ env: childEnv, cwd: config.cwd },
			),
			"get_info",
		);
		const { nativeContext: context } = z
			.object({ nativeContext: McpNativeContextSchema })
			.parse(info);
		if (context.actor.authType !== "external_agent")
			throw new Error("Lead requires a verified external-agent session");
		if (executor.executor === "thread-host") {
			try {
				const host = await loadThreadHost();
				if (!(await host.state(executor.session)).idle)
					throw new Error("Thread host Lead thread has an active run");
				const message = `Use TEDIX_AGENT_SESSION=thread-host:${executor.session} and TEDIX_EXTERNAL_AGENT=1 on each Tedix command.\n\n${prompt}`;
				const runId = await host.send(executor.session, message);
				const stop = () => host.interrupt(executor.session, runId);
				const timer = setTimeout(
					() => void stop().catch(() => {}),
					15 * 60_000,
				);
				try {
					const result = await host.watch(executor.session, runId);
					if (result.exit === 2) {
						await stop();
						await host.watch(
							executor.session,
							runId,
							undefined,
							Date.now() + 30_000,
						);
					}
					onExit?.(result.exit);
					return result.exit === 0;
				} finally {
					clearTimeout(timer);
				}
			} catch (error) {
				throw new ThreadHostTurnUnconfirmedError(String(error));
			}
		}
		const directory = join(configDir(env), "supervisor", "lead");
		mkdirSync(directory, { recursive: true, mode: 0o700 });
		const input = join(directory, "prompt.txt");
		const output = join(directory, `${executor.executor}.jsonl`);
		writeFileSync(input, prompt, { mode: 0o600 });
		writeFileSync(output, "", { mode: 0o600 });
		const launch = leadCommand(executor, input, output);
		const fds = [
			openSync(input, "r"),
			openSync(output, "w", 0o600),
			openSync(join(directory, "stderr.log"), "a", 0o600),
		];
		let child;
		try {
			child = spawn(launch.command, launch.args, {
				cwd: config.cwd,
				env: childEnv,
				detached: true,
				stdio: fds,
			});
		} finally {
			for (const fd of fds) closeSync(fd);
		}
		return await new Promise<boolean>((resolve) => {
			const stop = (signal: NodeJS.Signals) => {
				try {
					if (child.pid) process.kill(-child.pid, signal);
				} catch {
					/* Already exited. */
				}
			};
			let timedOut = false;
			let kill: ReturnType<typeof setTimeout> | undefined;
			const timer = setTimeout(() => {
				timedOut = true;
				stop("SIGTERM");
				kill = setTimeout(() => stop("SIGKILL"), 5000);
			}, 15 * 60_000);
			const clear = () => {
				clearTimeout(timer);
				if (kill) clearTimeout(kill);
			};
			child.once("error", () => {
				clear();
				resolve(false);
			});
			child.once("close", (code) => {
				clear();
				onExit?.(code);
				let receipt;
				try {
					const content = readFileSync(output, "utf8");
					receipt = resumeReceipt(content);
					if (
						content.split("\n").some((line) => {
							try {
								return JSON.parse(line).type === "turn.failed";
							} catch {
								return false;
							}
						})
					)
						receipt.failed = true;
				} catch {
					resolve(false);
					return;
				}
				resolve(
					!timedOut &&
						code === 0 &&
						!receipt.failed &&
						receipt.sessions.includes(executor.session) &&
						receipt.sessions.every((id) => id === executor.session),
				);
			});
			try {
				if (child.pid) onSpawn(child.pid);
			} catch {
				timedOut = true;
				stop("SIGKILL");
			}
		});
	};
}

/** An opt-in duty of the existing supervisor; receipts survive --once and restarts. */
export class LeadDuty {
	private running?: Promise<void>;
	private observe?: () => void;
	failed = false;
	constructor(
		private readonly deps: {
			env: NodeJS.ProcessEnv;
			read: ReadJson;
			now?: () => number;
			log?: (line: string) => void;
			run?: LeadRun;
		},
	) {}
	private log(line: string) {
		(this.deps.log ?? ((line) => supervisorLog(this.deps.env, line)))(
			`Lead: ${line}`,
		);
	}
	private now() {
		return (this.deps.now ?? Date.now)();
	}

	async tick(wait = false): Promise<void> {
		this.observe?.();
		if (!this.running) {
			this.running = this.pass()
				.catch(() => {
					this.failed = true;
					this.log("duty failed; inspect configuration and retained receipt");
				})
				.finally(() => {
					this.running = undefined;
					this.observe = undefined;
				});
		}
		if (wait) await this.running;
	}

	private async pass(): Promise<void> {
		const root = configDir(this.deps.env);
		const path = join(root, "supervisor-lead.json");
		if (!existsSync(path)) return;
		const value = JSON.parse(readFileSync(path, "utf8"));
		if (value.enabled === false) return;
		const config = configSchema.parse(value);
		let latestDuty: SupervisorDutyStatus | undefined;
		const record = (update: Partial<SupervisorDutyStatus>) => {
			try {
				latestDuty = recordDutyStatus(
					this.deps.env,
					{
						id: `lead:${config.organization}:${config.workspace}`,
						kind: "task",
						workspace: config.workspace,
						organization: config.organization,
						executor: update.lastExecutor ?? config.executors[0]!.executor,
					},
					update,
					this.now(),
				);
			} catch {
				this.log("duty status could not be saved");
			}
		};
		const lock = beginFileLock(join(root, "supervisor", "lead-lock"));
		this.observe = () => record({});
		try {
			if (!lock.ready()) return;
			const statePath = join(root, "supervisor", "lead-state.json");
			const state = existsSync(statePath)
				? JSON.parse(readFileSync(statePath, "utf8"))
				: {};
			// A child can outlive a crashed supervisor. Never launch over it, even when overdue.
			if (
				Number.isSafeInteger(state.pid) &&
				state.pid > 0 &&
				alive(state.pid)
			) {
				const verified =
					typeof state.session === "string" &&
					typeof state.identity === "string" &&
					laneProcessIdentity(state.pid, state.session, config.cwd) ===
						state.identity;
				record({
					state: verified ? "running" : "unknown",
					lastProblem: verified
						? null
						: "Retained Lead process identity is unverified; no second pass launched",
				});
				return;
			}
			const now = this.now();
			if (
				typeof state.startedAt === "number" &&
				now - state.startedAt < config.intervalMinutes * 60_000
			) {
				record({
					state: "waiting",
					retryAt: new Date(
						state.startedAt + config.intervalMinutes * 60_000,
					).toISOString(),
				});
				return;
			}
			let activeSession: string | undefined;
			let activePid: number | null = null;
			const save = (pid: number | null, identity?: string) => {
				writeFileSync(
					`${statePath}.tmp`,
					JSON.stringify({
						startedAt: now,
						pid,
						session: activeSession,
						identity:
							identity ??
							(pid && activeSession
								? laneProcessIdentity(pid, activeSession, config.cwd)
								: undefined),
					}),
					{ mode: 0o600 },
				);
				renameSync(`${statePath}.tmp`, statePath);
			};
			save(null);
			this.failed = false;
			const prompt = `Run exactly one Lead pass. Read the Lead playbook at ${config.playbook} and the current status document at ${config.status}, using Tedix --workspace ${config.workspace} --organization ${config.organization}. Follow the playbook's judgement loop once and record the result in that status document and relevant Tedix Work comments. Re-read current Work and admission before execution; preserve dispatcher-owned Attempts. Do not create a scheduler, sleep for another pass, or change this duty's configuration. Human consent, MFA and required user presence remain with the human. Stop after this pass.`;
			for (const [index, executor] of config.executors.entries()) {
				activeSession = `${executor.executor}:${executor.session}`;
				record({
					state: "running",
					lastRunAt: new Date(this.now()).toISOString(),
					lastExecutor: executor.executor,
					retryAt: null,
					lastProblem: null,
				});
				this.log(
					`${index ? "fallback to" : "starting"} ${executor.executor} session ${executor.session}`,
				);
				let ok = false;
				let exitCode: number | null = null;
				try {
					ok = await (this.deps.run ?? leadRunner(this.deps.env))(
						config,
						executor,
						prompt,
						(pid) => {
							activePid = pid;
							save(pid);
							const session = activeSession!;
							void waitForLaneProcessIdentity(pid, session, config.cwd).then(
								(identity) => {
									if (
										identity &&
										activePid === pid &&
										activeSession === session
									)
										save(pid, identity);
								},
							);
						},
						(code) => {
							exitCode = code;
						},
					);
				} catch (error) {
					if (error instanceof ThreadHostTurnUnconfirmedError) {
						record({ state: "unknown", lastProblem: error.message });
						this.log(error.message);
						return;
					}
					this.log(
						`${executor.executor} launch or receipt failed: ${error instanceof Error ? error.message : "unknown error"}`,
					);
				}
				activePid = null;
				save(null);
				record({
					state: ok ? "waiting" : "failed",
					lastExitAt: new Date(this.now()).toISOString(),
					lastExitCode: exitCode,
					lastExecutor: executor.executor,
					retryAt: new Date(
						now + config.intervalMinutes * 60_000,
					).toISOString(),
					lastProblem: ok
						? null
						: "Lead pass failed; inspecting the retained output may be needed",
				});
				const reason = `${executor.executor} ${ok ? "pass finished" : "pass failed"}${
					index
						? ` after fallback from ${config.executors
								.slice(0, index)
								.map((e) => e.executor)
								.join(", ")}`
						: ""
				}`;
				this.log(reason);
				try {
					await this.deps.read(
						[
							"--workspace",
							config.workspace,
							"--organization",
							config.organization,
							"work",
							"dispatcher-health-record",
							"--input",
							JSON.stringify({
								reporterId: dispatcherReporterId(this.deps.env),
								executor: executor.executor,
								lane: supervisorTaskLaneId(
									`lead:${config.organization}:${config.workspace}`,
								),
								running: true,
								observedAt: new Date(this.now()).toISOString(),
								lastAdmissionAt: null,
								topReason: { reason, count: 1 },
								duty: latestDuty
									? supervisorDutyHealth(latestDuty, this.now())
									: undefined,
							}),
						],
						15_000,
					);
				} catch {
					this.log(`${executor.executor} health report failed`);
				}
				if (ok) return;
			}
			this.failed = true;
			this.log(
				"all configured executors failed; next pass follows the configured cadence",
			);
		} finally {
			lock.release();
		}
	}
}
