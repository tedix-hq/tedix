/**
 * Deliver answers and automatic drafts to their originating local sessions.
 * Hooks and the supervisor share the blocking Work wait and delivery receipts.
 * Codex uses queue-or-resume; closed Claude sessions resume in their directory.
 * Unavailable sessions leave answers undelivered; no other chat is selected.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { localSessionTraits } from "./local-session-traits";
import { readAuthStatus } from "./auth-resolve";
import { pruneStatusFiles } from "./hooks/agent-status-files";
import { codexQueuePath } from "./hooks/answer-delivery";
import { AWAIT_DRAFT_MAX_MS, AWAIT_MAX_MS } from "./hooks/await-input";
import { peek } from "./hooks/decision-capture-state";
import { cliRead, type ReadJson } from "./hooks/cli-json-read";
import { beginFileLock } from "./local-file-lock";
import { parseOptions } from "./options";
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
import { configDir, pause, supervisorLog } from "./supervise-runtime";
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

export const HOST_AGENT_INTERVAL_MS = 30_000;
/** After `await-input` gave up, with a minute of grace for its last read. */
export const CODEX_IDLE_MS = AWAIT_DRAFT_MAX_MS + 60_000;
/** How long an open Codex window gets to take the queued message. */
export const QUEUE_PICKUP_MS = 45_000;
const QUEUE_POLL_MS = 3000;
/** Recheck a question without a deliverable draft at most this often. */
const RECHECK_MAX_MS = 10 * 60 * 1000;
const PRUNE_EVERY_MS = 60 * 60 * 1000;

/** Binding reads are local: avoid a full CLI child startup inside their 5 s budget. */
export const hostAgentRead: ReadJson = async (
	args,
	timeoutMs,
	input,
	options,
) => {
	if (
		args.length === 5 &&
		args[0] === "-w" &&
		args.slice(2).join(" ") === "auth status --json"
	)
		return JSON.parse(
			JSON.stringify(readAuthStatus(parseOptions(args).options)),
		);
	return cliRead(args, timeoutMs, input, {
		...options,
		env: {
			...(options?.env ?? process.env),
			TEDIX_CLI_COMPONENT: "supervisor",
		},
	});
};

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
	private readonly recheck = new Map<string, { at: number; delay: number }>();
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
				const due =
					localSessionTraits(candidate.host).draftDelivery === "queue"
						? candidate.ageMs >= CODEX_IDLE_MS
						: candidate.ageMs >= AWAIT_MAX_MS;
				if (!due || this.logged.has(candidate.requestId)) return 0;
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
				if (!sent) {
					const delay = Math.min(
						(backoff?.delay ?? HOST_AGENT_INTERVAL_MS / 2) * 2,
						RECHECK_MAX_MS,
					);
					this.recheck.set(candidate.requestId, { at: now + delay, delay });
				}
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
	async toCodex(
		session: string,
		message: string,
		cwd: string,
		onQueued?: () => void,
		deliveryKey?: string,
	) {
		const key = createHash("sha256").update(session).digest("hex");
		const directory = join(
			configDir(this.deps.env),
			"supervisor",
			"codex-queue",
		);
		const lock = beginFileLock(
			join(configDir(this.deps.env), "supervisor", "codex-locks", key),
		);
		try {
			if (!lock.ready()) return "queue-pending" as const;
			const receipt = deliveryKey
				? join(
						directory,
						`${createHash("sha256").update(`${session}:${deliveryKey}`).digest("hex")}.delivered.json`,
					)
				: undefined;
			const messageHash = createHash("sha256").update(message).digest("hex");
			if (receipt && existsSync(receipt)) {
				const saved = peek(receipt);
				if (saved?.messageHash !== messageHash) return "queue-pending" as const;
				if (saved.via === "codex_queue" || saved.via === "codex_resume")
					return saved.via;
				return "queue-pending" as const;
			}
			const outcome = await this.dispatchCodex(session, message, cwd, onQueued);
			if (receipt && (outcome === "codex_queue" || outcome === "codex_resume"))
				writeFileSync(receipt, JSON.stringify({ messageHash, via: outcome }), {
					mode: 0o600,
				});
			return outcome;
		} finally {
			lock.release();
		}
	}

	private async dispatchCodex(
		session: string,
		message: string,
		cwd: string,
		onQueued?: () => void,
	): Promise<
		| "codex_queue"
		| "codex_resume"
		| "queue-failed"
		| "queue-pending"
		| "resume-failed"
	> {
		const messageHash = createHash("sha256").update(message).digest("hex");
		const receipt = codexQueuePath(this.deps.env, session);
		const saved = peek(receipt);
		if (
			this.deps.codex.resolveTranscript &&
			!(await this.deps.codex.resolveTranscript(session))
		)
			return "queue-failed";
		if (
			existsSync(receipt) &&
			(!saved ||
				saved.messageHash !== messageHash ||
				typeof saved.id !== "string" ||
				typeof saved.offset !== "number")
		)
			return "queue-pending";
		const item = saved
			? { id: saved.id as string, offset: saved.offset as number }
			: await this.deps.codex.queue(session, message);
		if (!item) return "queue-failed";
		if (!saved) {
			mkdirSync(dirname(receipt), { recursive: true, mode: 0o700 });
			writeFileSync(receipt, JSON.stringify({ ...item, messageHash }), {
				mode: 0o600,
			});
		}
		onQueued?.();
		const sleep = this.deps.sleep ?? pause;
		const until = this.now() + QUEUE_PICKUP_MS;
		for (;;) {
			// Only the session transcript proves a window took it: Codex can drop a
			// queued item for a thread nobody has open without running it.
			if (this.deps.codex.received(session, message, item.offset)) {
				rmSync(receipt, { force: true });
				return "codex_queue";
			}
			if (this.now() + QUEUE_POLL_MS > until) break;
			await sleep(QUEUE_POLL_MS);
		}
		const withdrawn = this.deps.codex.withdraw(item.id);
		if (this.deps.codex.received(session, message, item.offset)) {
			rmSync(receipt, { force: true });
			return "codex_queue";
		}
		// A missing row or failed deletion does not prove another host isn't taking it.
		if (!withdrawn) return "queue-pending";
		rmSync(receipt, { force: true });
		return (await this.deps.codex.resume(session, message, cwd))
			? "codex_resume"
			: "resume-failed";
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
