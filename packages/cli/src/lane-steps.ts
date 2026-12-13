import type { WorkAttemptStepKind } from "@tedix/api-contract/schemas/work-attempt-steps";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { scrubText } from "@tedix/context-core/trace-safety";
import { isAttemptRefusal, isMissingAgentSession } from "./lease-renewer";
import { agentTraits } from "./agent-traits";
import { STEP_TEXT_LIMIT, stepText, type LaneStep } from "./lane-step-text";

/** What someone sent to a run in progress. */
export interface RunMessage {
	id: string;
	kind: "follow_up" | "stop";
	body: string;
	senderType: string;
	senderId: string;
	/** Send now may interrupt the active turn if it cannot be steered. */
	interrupt?: boolean;
	createdAt?: string;
}

const STEP_BATCH = 50;
const STEP_BUFFER = 500;
const STEP_WAIT_MS = 10_000;
export const RUN_STEP_SEND_BUDGET_MS = 20_000;
/** Hard worker limit, including connection and catalog setup. */
export const RUN_CALL_TIMEOUT_MS = RUN_STEP_SEND_BUDGET_MS + 15_000;
/** How often the runner calls `tick`, and a run with new steps sends them. */
export const RUN_STEP_FLUSH_MS = 5_000;
/**
 * How often a run with nothing to send asks for messages and repository
 * inspection claims. A viewer waits on that claim, so an idle agent must
 * still pick it up well inside the viewer's 30 s budget.
 */
export const RUN_STEP_POLL_MS = 15_000;
/**
 * The server allows one caller 30 step calls a minute across all its runs, so
 * the runs of one runner share 24: each sends at most once per this many
 * milliseconds times the number of runs.
 */
const RUN_STEP_SHARE_MS = 2_500;
const RUN_STEP_BACKOFF_MAX_MS = 60_000;
const RATE_LIMITED = /rate limit exceeded|too many requests|\b429\b/i;

export type StepExecutor =
	| "codex"
	| "claude-code"
	| "opencode"
	| "devin"
	| "tedi"
	| "antigravity"
	| "cursor";

/**
 * The steps one agent event stands for. Only what the agent said and which
 * command, tool or file it touched: never tool output or file contents.
 * Shapes this runner does not know produce no step.
 */
export function laneAgentSteps(
	executor: StepExecutor,
	event: unknown,
): LaneStep[] {
	if (!isRecord(event)) return [];
	const steps: LaneStep[] = [];
	const add = (kind: LaneStep["kind"], text: string) => {
		if (text) steps.push({ kind, text: text.slice(0, STEP_TEXT_LIMIT) });
	};
	const parser = agentTraits(executor).stepParser;
	return parser ? parser(event, steps, add) : steps;
}

/** The server this runner talks to has no step tool; the run goes on without it. */
export class RunStepsUnavailableError extends Error {}

/** Turn-end follow-up reads failed after retrying; the caller must not treat unread messages as empty. */
export class TurnEndFollowUpReadError extends Error {
	readonly lastError?: string;
	constructor(lastError?: string) {
		super(
			lastError
				? `Could not read follow-ups at turn end after three tries: ${lastError}`
				: "Could not read follow-ups at turn end after three tries",
		);
		this.name = "TurnEndFollowUpReadError";
		this.lastError = lastError;
	}
}

type QueuedStep = LaneStep & { seq: number; at: number };

export interface RunStepQueue {
	steps: QueuedStep[];
	appliedMessageIds: string[];
}

export type SendRunSteps = (
	steps: QueuedStep[],
	appliedMessageIds: string[],
) => Promise<unknown>;

/**
 * Buffers one run's steps and sends them in order. Each send also returns the
 * messages people sent to the run. The server returns a message again until
 * this run reports it applied, so each one is passed on once, by id. A failed
 * send keeps its steps and applied ids for retry. Timed sends never throw;
 * endTurn refuses to finish when it cannot check for follow-ups after retrying.
 */
export function createRunStepLog(options: {
	seq?: number;
	queued?: RunStepQueue;
	send: SendRunSteps;
	poll?: (appliedMessageIds: string[]) => Promise<unknown>;
	onLeaseLost?: (missingSession: boolean) => void;
	onReply?: (result: unknown) => void;
	onSeq?: (seq: number) => void;
	onMessage: (message: RunMessage) => void;
	log: (event: string, detail: string) => void;
	/** How many runs this runner has under way; they share one call budget. */
	runs?: () => number;
	now?: () => number;
}) {
	const now = options.now ?? Date.now;
	let seq = options.seq ?? 0;
	let buffer = [...(options.queued?.steps ?? [])];
	const applied = new Set(options.queued?.appliedMessageIds);
	let unavailable = false;
	let finished = false;
	let failures = 0;
	let lastError: string | undefined;
	let sentAt = Number.NEGATIVE_INFINITY;
	// After a rate-limit refusal: the wait before the next timed send, and
	// the time before which a send that is refused again is not logged.
	let backoffMs = 0;
	let quietUntil = Number.NEGATIVE_INFINITY;
	let inFlight: Promise<boolean> | undefined;
	const seen = new Set(applied);
	const stop = () => {
		finished = true;
		unavailable = true;
		buffer = [];
		applied.clear();
	};
	const sendOnce = async (pollOnly = false): Promise<boolean> => {
		const steps = pollOnly ? [] : buffer.slice(0, STEP_BATCH);
		const ids = [...applied].slice(0, STEP_BATCH);
		let result: unknown;
		sentAt = now();
		try {
			// The native sender bounds the poll at dispatch. A second timer here
			// would expire during setup and leave the first poll running.
			result =
				pollOnly && options.poll
					? await options.poll(ids)
					: await options.send(steps, ids);
			if (unavailable) return true;
			if (!isRecord(result) || !Array.isArray(result.pending))
				throw new Error("Run step reply omitted pending messages");
			if (!finished) options.onReply?.(result);
		} catch (error) {
			if (unavailable) return true;
			const errorDetail = String(error).slice(0, 400);
			lastError = errorDetail;
			if (error instanceof RunStepsUnavailableError) {
				unavailable = true;
				buffer = [];
				applied.clear();
				options.log(
					"run-steps-unavailable",
					`This run goes on without a step log: ${error.message}`,
				);
			} else if (isAttemptRefusal(error, "step")) {
				const notify = !finished;
				stop();
				if (notify) options.onLeaseLost?.(isMissingAgentSession(error));
				options.log(
					"run-steps-stopped",
					"The run lost its session or Attempt and sends no more steps",
				);
			} else if (RATE_LIMITED.test(String(error))) {
				backoffMs = Math.min(
					RUN_STEP_BACKOFF_MAX_MS,
					Math.max(RUN_STEP_FLUSH_MS, backoffMs) * 2,
				);
				if (sentAt >= quietUntil) {
					quietUntil = sentAt + backoffMs;
					options.log(
						"run-steps-failed",
						`Next send in ${backoffMs / 1000} s: ${errorDetail}`,
					);
				}
			} else {
				// One slow or lost answer is retried with the same batch on the
				// next send; only a second failure in a row is reported.
				failures++;
				if (failures === 1) options.log("run-steps-retrying", errorDetail);
				else if (failures === 2) options.log("run-steps-failed", errorDetail);
			}
			return false;
		}
		// A successful message poll says nothing about a pending step write.
		if (!pollOnly || !buffer.length) failures = 0;
		lastError = undefined;
		backoffMs = 0;
		quietUntil = Number.NEGATIVE_INFINITY;
		const sent = new Set(steps.map((step) => step.seq));
		buffer = buffer.filter((step) => !sent.has(step.seq));
		for (const id of ids) applied.delete(id);
		if (finished) return true;
		for (const message of result.pending) {
			if (
				!isRecord(message) ||
				typeof message.id !== "string" ||
				(message.kind !== "follow_up" && message.kind !== "stop") ||
				seen.has(message.id)
			)
				continue;
			seen.add(message.id);
			try {
				options.onMessage({
					id: message.id,
					kind: message.kind,
					body: typeof message.body === "string" ? message.body : "",
					senderType:
						typeof message.senderType === "string"
							? message.senderType
							: "unknown",
					senderId:
						typeof message.senderId === "string" ? message.senderId : "",
					...(message.kind === "follow_up" && message.interrupt === true
						? { interrupt: true }
						: {}),
					...(typeof message.createdAt === "string"
						? { createdAt: message.createdAt }
						: {}),
				});
			} catch (error) {
				options.log("run-message-failed", String(error).slice(0, 400));
			}
		}
		return true;
	};
	const round = () =>
		(inFlight ??= (async () => {
			for (let sends = 0; sends < 10; sends++) {
				if (!(await sendOnce())) return false;
				if (!buffer.length && !applied.size) return true;
			}
			return false;
		})().finally(() => {
			inFlight = undefined;
		}));
	return {
		stop,
		add(kind: LaneStep["kind"], text: string, choices?: string[]) {
			const bounded = stepText(text);
			if (!bounded) return;
			const offered = (choices ?? [])
				.map((choice) => stepText(choice, 100))
				.filter(Boolean);
			const step = {
				seq: seq++,
				at: Date.now(),
				kind,
				text: bounded,
				...(kind === "question" && offered.length >= 2
					? { choices: offered.slice(0, 5) }
					: {}),
			};
			if (!unavailable) {
				buffer.push(step);
				if (buffer.length > STEP_BUFFER) buffer.shift();
				options.onSeq?.(seq);
			}
			return step;
		},
		applied(ids: string[]) {
			if (unavailable) return;
			for (const id of ids) {
				seen.add(id);
				applied.add(id);
			}
		},
		snapshot(): RunStepQueue {
			return { steps: [...buffer], appliedMessageIds: [...applied] };
		},
		/**
		 * Called on a timer. Sends when a send is due: every 5 seconds while
		 * there are steps to send, every 15 seconds to read messages and
		 * inspection claims when there are none, less often when several runs share the budget, and
		 * after the backoff when the server refused the last send as too many.
		 */
		async tick(): Promise<void> {
			if (unavailable || inFlight) return;
			const idle = !buffer.length && !applied.size;
			const shared = Math.max(1, options.runs?.() ?? 1) * RUN_STEP_SHARE_MS;
			const wait = Math.max(
				idle ? RUN_STEP_POLL_MS : RUN_STEP_FLUSH_MS,
				Math.ceil(shared / RUN_STEP_FLUSH_MS) * RUN_STEP_FLUSH_MS,
				backoffMs,
			);
			// Half a tick of slack: a timer that fires a little early still sends.
			if (now() - sentAt >= wait - RUN_STEP_FLUSH_MS / 2) await this.flush();
		},
		/**
		 * Send what is buffered and read new messages. `fresh` waits for a send
		 * already under way and then sends again, so the answer is no older than
		 * the call. Waits at most `waitMs`; the send itself goes on. False means
		 * the send failed, timed out or left buffered steps or applied ids.
		 */
		async flush(fresh = false, waitMs = STEP_WAIT_MS): Promise<boolean> {
			if (unavailable) return true;
			let expired = false;
			let timer: ReturnType<typeof setTimeout> | undefined;
			const work = (async () => {
				if (fresh && inFlight) await inFlight;
				return !expired && (unavailable || (await round()));
			})();
			try {
				return await Promise.race([
					work,
					new Promise<false>((done) => {
						timer = setTimeout(() => {
							expired = true;
							done(false);
						}, waitMs);
					}),
				]);
			} finally {
				clearTimeout(timer);
			}
		},
		/** A late progress response must not steer a run that has already ended. */
		async finish(): Promise<void> {
			finished = true;
			if (!unavailable) await round();
		},
		async endTurn(): Promise<void> {
			// Never queue a fresh message check behind a pending or failed
			// progress write. A healthy fresh flush can answer both at once.
			const pollOnly = !!inFlight || failures > 0 || backoffMs > 0;
			if (!pollOnly && (await this.flush(true))) return;
			for (let tries = pollOnly ? 0 : 1; tries < 3; tries++)
				if (unavailable || (await sendOnce(true))) return;
			throw new TurnEndFollowUpReadError(lastError);
		},
	};
}
