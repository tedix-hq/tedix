/**
 * Deliver answers and automatic drafts to their originating local sessions.
 * Hooks and the supervisor share the blocking Work wait and delivery receipts.
 * Codex uses queue-or-resume; closed Claude sessions resume in their directory.
 * Unavailable sessions leave answers undelivered; no other chat is selected.
 */
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pruneStatusFiles } from "./hooks/agent-status-files";
import type { ReadJson } from "./hooks/cli-json-read";
import {
	deliverToCodex,
	draftIsDue,
	type DraftRecheck,
	nextDraftRecheck,
} from "./host-agent-session";
import { beginFileLock } from "./local-file-lock";
import {
	headlessLeadDriver,
	type LeadDelivery,
	type LeadDriver,
	type LeadHost,
} from "./supervise-delivery";
import {
	claudeDriver,
	type ClaudeDriver,
	type CodexDriver,
	resumeDriver,
} from "./supervise-drivers";
import { configDir, supervisorLog } from "./supervise-runtime";
import { LeadDuty } from "./supervise-lead";
import type { LeadRun } from "./supervise-lead-config";
import { alertStrandedLogins } from "./supervise-login";
import { type LocalSession, waitingQuestions } from "./supervise-questions";
import {
	deliveryPath,
	drainAnswers,
	type SupervisorAnswersState,
} from "./supervisor-answers";
import {
	beat,
	refreshHealth,
	type SupervisorHealthState,
} from "./supervisor-health";
import {
	consider,
	pickupCommitHandoffs,
	pickupWork,
	type SupervisorPickupState,
} from "./supervisor-pickup";

export {
	CODEX_IDLE_MS,
	HOST_AGENT_INTERVAL_MS,
	hostAgentRead,
	QUEUE_PICKUP_MS,
} from "./host-agent-session";

const PRUNE_EVERY_MS = 60 * 60 * 1000;

export interface HostAgentDeps {
	env: NodeJS.ProcessEnv;
	read: ReadJson;
	codex: CodexDriver;
	/** Defaults to the real `claude` CLI and its session registry. */
	claude?: ClaudeDriver;
	drivers?: Partial<Record<LeadHost, LeadDriver>>;
	leadRun?: LeadRun;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
	log?: (line: string) => void;
}

/** One pass with per-question backoff; `supervise --once` runs a fresh one. */
export class HostAgent {
	private readonly recheck = new Map<string, DraftRecheck>();
	private readonly logged = new Set<string>();
	private prunedAt = Number.NEGATIVE_INFINITY;
	private readonly health: SupervisorHealthState;
	private readonly pickup: SupervisorPickupState;
	private readonly answers: SupervisorAnswersState;

	private readonly lead: LeadDuty;
	constructor(private readonly deps: HostAgentDeps) {
		this.lead = new LeadDuty({ ...deps, run: deps.leadRun });
		const now = () => this.now();
		const log = (line: string) => this.log(line);
		this.health = {
			deps,
			now,
			log,
			healthReportedAt: Number.NEGATIVE_INFINITY,
			healthPass: undefined,
			fullHealth: new Map(),
			reportedHealth: new Map(),
			beating: false,
		};
		this.answers = {
			deps,
			log,
			driver: (host) => this.driver(host),
			deliver: (local, message, keys) => this.deliver(local, message, keys),
			bindings: new Map(),
			noted: new Map(),
			officeReported: new Set(),
			inputCursors: new Map(),
			retryAt: new Map(),
			resuming: new Set(),
		};
		this.pickup = {
			answers: this.answers,
			now,
			logged: this.logged,
			toCodex: (...args) => this.toCodex(...args),
		};
	}

	private log(line: string): void {
		(this.deps.log ?? ((l) => supervisorLog(this.deps.env, l)))(line);
	}

	private now(): number {
		return (this.deps.now ?? Date.now)();
	}

	/** Questions read and failed reads in the last pass. */
	lastPass = { checked: 0, failed: 0 };
	get leadFailed(): boolean {
		return this.lead.failed;
	}

	/**
	 * Returns the number of drafts delivered in this pass. `waitForLead` also
	 * waits for the health reports this pass started.
	 */
	async tick(waitForLead = false): Promise<number> {
		try {
			alertStrandedLogins(this.deps.env);
		} catch (error) {
			this.log(`Login alert failed: ${String(error)}`);
		}
		const lead = this.lead.tick(waitForLead);
		let delivered = 0;
		this.lastPass = { checked: 0, failed: 0 };
		const now = this.now();
		if (now - this.prunedAt >= PRUNE_EVERY_MS) {
			this.prunedAt = now;
			pruneStatusFiles(this.deps.env, now);
		}
		const drafts = Promise.all(
			waitingQuestions(this.deps.env, now).map(async (candidate) => {
				if (!draftIsDue(candidate) || this.logged.has(candidate.requestId))
					return 0;
				const backoff = this.recheck.get(candidate.requestId);
				if (backoff && backoff.at > now) return 0;
				let sent = false;
				this.lastPass.checked++;
				try {
					sent = await consider(this.pickup, candidate);
				} catch (error) {
					this.lastPass.failed++;
					if (!backoff)
						this.log(
							`${candidate.host} ${candidate.session}: check failed: ${(error as Error).message?.slice(0, 200)}`,
						);
				}
				if (!sent)
					this.recheck.set(candidate.requestId, nextDraftRecheck(now, backoff));
				return sent ? 1 : 0;
			}),
		);
		try {
			delivered += await this.pickupCommitHandoffs();
			delivered += await this.pickupWork();
		} catch (error) {
			this.log(
				`Work delivery failed: ${(error as Error).message?.slice(0, 200)}`,
			);
		}
		try {
			delivered += await this.drainAnswers(now);
		} catch (error) {
			this.log(
				`answer delivery failed: ${(error as Error).message?.slice(0, 200)}`,
			);
		}
		this.refreshHealth(!waitForLead);
		if (waitForLead) await this.health.healthPass;
		await lead;
		delivered += (await drafts).reduce<number>((sum, count) => sum + count, 0);
		return delivered;
	}

	refreshHealth(live = false): void {
		refreshHealth(this.health, live);
	}

	beat(): Promise<void> {
		return beat(this.health);
	}

	pickupCommitHandoffs(): Promise<number> {
		return pickupCommitHandoffs(this.pickup);
	}

	pickupWork(session?: string): Promise<number> {
		return pickupWork(this.pickup, session);
	}

	drainAnswers(now: number): Promise<number> {
		return drainAnswers(this.answers, now);
	}

	/**
	 * Queue a message for a Codex thread; an open window takes it (its
	 * transcript confirms), else the queued copy is withdrawn and the thread
	 * resumes headless. `onQueued` runs once the queue accepted it.
	 */
	toCodex(
		session: string,
		message: string,
		cwd: string,
		onQueued?: () => void,
		deliveryKey?: string,
	) {
		return deliverToCodex(
			this.deps,
			session,
			message,
			cwd,
			onQueued,
			deliveryKey,
		);
	}

	private drivers: Record<LeadHost, LeadDriver> | undefined;

	private driver(host: LeadHost): LeadDriver {
		if (!this.drivers) {
			const claude = this.deps.claude ?? claudeDriver(this.deps.env);
			this.drivers = {
				"claude-code": headlessLeadDriver(claude, claude.open),
				cursor: headlessLeadDriver(resumeDriver("cursor", this.deps.env)),
				antigravity: headlessLeadDriver(
					resumeDriver("antigravity", this.deps.env),
				),
				devin: headlessLeadDriver(resumeDriver("devin", this.deps.env)),
				opencode: headlessLeadDriver(resumeDriver("opencode", this.deps.env)),
				codex: {
					deliver: async (session, message, cwd, deliveryKey) => {
						const via = await this.toCodex(
							session,
							message,
							cwd,
							undefined,
							deliveryKey,
						);
						return via === "codex_queue" || via === "codex_resume"
							? { via }
							: {
									unconfirmed: via === "queue-pending",
									reason: `codex ${via}; queued reply not confirmed; retaining its receipt without another agent turn`,
								};
					},
				},
				...this.deps.drivers,
			};
		}
		return this.drivers[host];
	}

	/** Keep confirmed deliveries across restart if the server acknowledgment failed. */
	private async deliver(
		local: LocalSession,
		message: string,
		keys: string[],
	): Promise<LeadDelivery> {
		const paths = keys.map((key) => deliveryPath(this.deps.env, local, key));
		const lock = beginFileLock(
			deliveryPath(this.deps.env, local, "session-lock"),
		);
		try {
			if (!lock.ready())
				return { reason: "another delivery is in progress", unconfirmed: true };
			if (paths.some((path) => existsSync(path)))
				return {
					reason: "a previous delivery is retained; no duplicate turn started",
					unconfirmed: true,
				};
			mkdirSync(join(configDir(this.deps.env), "supervisor", "deliveries"), {
				recursive: true,
				mode: 0o700,
			});
			for (const path of paths)
				writeFileSync(
					path,
					JSON.stringify({ session: local.nativeSession, state: "pending" }),
					{ mode: 0o600 },
				);
			const run = await this.driver(local.host).deliver(
				local.nativeSession,
				message,
				local.cwd,
				keys.join(":"),
			);
			for (const path of paths) {
				if (run.via)
					writeFileSync(path, JSON.stringify({ via: run.via }), {
						mode: 0o600,
					});
				else rmSync(path, { force: true });
			}
			return run;
		} finally {
			lock.release();
		}
	}
}
