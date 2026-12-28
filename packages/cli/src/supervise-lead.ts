import { alive } from "./process-alive";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ReadJson } from "./hooks/cli-json-read";
import { AgentTurnUnconfirmedError } from "./lane-session";
import { errorMessageText } from "./lane-step-text";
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
import { configDir, supervisorLog } from "./supervise-runtime";
import {
	LEAD_CONFIG_FILE,
	leadConfigSchema,
	type LeadRun,
} from "./supervise-lead-config";
import { leadRunner } from "./supervise-lead-runner";

function readLeadJson(path: string) {
	const contents = readFileSync(path, "utf8");
	try {
		return JSON.parse(contents);
	} catch (error) {
		const message = error instanceof Error ? error.message : "unknown error";
		throw new Error(`Invalid JSON in ${basename(path)}: ${message}`);
	}
}

const HEALTH_RETRY_DELAYS_MS = [2_000, 8_000, 30_000];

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
			sleep?: (ms: number) => Promise<void>;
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

	/** Off the pass: a failed report must not stay stale until the next pass. */
	private async retryHealthReport(
		executor: string,
		args: string[],
	): Promise<void> {
		const sleep =
			this.deps.sleep ??
			((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
		for (const [index, delayMs] of HEALTH_RETRY_DELAYS_MS.entries()) {
			this.log(
				`${executor} health report retry ${index + 1}/${HEALTH_RETRY_DELAYS_MS.length} in ${delayMs} ms`,
			);
			await sleep(delayMs);
			try {
				await this.deps.read(args, 15_000);
				this.log(`${executor} health report succeeded on retry ${index + 1}`);
				return;
			} catch {}
		}
		this.log(`${executor} health report failed after retries`);
	}

	async tick(wait = false): Promise<void> {
		this.observe?.();
		if (!this.running) {
			this.running = this.pass()
				.catch((error: unknown) => {
					this.failed = true;
					const message = errorMessageText(error).replace(/\s+/g, " ");
					this.log(`duty failed: ${message || "unknown error"}`);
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
		const path = join(root, LEAD_CONFIG_FILE);
		if (!existsSync(path)) return;
		const value = readLeadJson(path);
		if (value.enabled === false) return;
		const config = leadConfigSchema.parse(value);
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
					(line) => this.log(line),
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
			const state = existsSync(statePath) ? readLeadJson(statePath) : {};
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
					if (error instanceof AgentTurnUnconfirmedError) {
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
				const reportArgs = [
					"--workspace",
					config.workspace,
					"--organization",
					config.organization,
					"work",
					"runner-health-record",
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
				];
				try {
					await this.deps.read(reportArgs, 15_000);
				} catch {
					this.log(`${executor.executor} health report failed`);
					void this.retryHealthReport(executor.executor, reportArgs);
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
