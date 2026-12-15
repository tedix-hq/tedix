import {
	EMPTY_RUNNER_AWAKE_MASK,
	RUNNER_AWAKE_MASK_LENGTH,
	RUNNER_AWAKE_SLOT_MS,
	RUNNER_HOUR_MS,
	RUNNER_MINUTE_MS,
	RunnerEventSchema,
	RunnerWindowEventSchema,
	RunnerOutcomeSchema,
	type RunnerHoldReasonSchema,
	type RunnerThroughputSnapshot,
} from "@tedix/api-contract/schemas/runner-throughput";
import { routingTierSchema } from "@tedix/api-contract/schemas/runner-routing";
import type { z } from "zod";
import { laneCommand } from "./lane-command";
import { createLaneReporter } from "./lane-reporter";
import { errorMessageText } from "./lane-step-text";

const REPORT_MS = 3 * 60_000;
// Unsent hours stay pending and go with the next report, so one failed call
// (a wake before the network is back, a stalled event loop) loses nothing.
// Only a failure that outlasts several awake report intervals is worth a log.
const FAILURES_BEFORE_LOG = 5;
const FAILING_MS_BEFORE_LOG = 15 * 60_000;
const MAX_PENDING_HOURS = 8;
type Admission = {
	title: string;
	reviewStep: unknown;
	tier: unknown;
	provider: string;
};
type HoldReason = z.infer<typeof RunnerHoldReasonSchema>;

const holdReasons: [HoldReason, RegExp][] = [
	["gateway_limit", /gateway rate limit/i],
	["authentication", /sign.in|authenticat|credential/i],
	["machine_resources", /memory|disk|machine.admission/i],
	["live_attempt", /live attempt|already running/i],
	["coordinator", /coordinator/i],
	["dependencies", /dependenc|blocked by/i],
	["repository", /repository|checkout/i],
	["scheduled", /scheduled|not.before/i],
	["waiting_on_person", /human|person|interaction|delegation|consent|mfa/i],
	["routing", /assigned|routing|model pin|requires .* on model/i],
	["capacity", /capacity|quota|limit|paused|unavailable|busy/i],
];

const MAX_MINUTE_REASONS = 8;
const lockWait = (reason: string, lock: "source" | "worktree") => {
	const seconds = new RegExp(`([\\d.]+) s waiting for the ${lock} lock`).exec(
		reason,
	)?.[1];
	return seconds === undefined ? 0 : Math.round(Number(seconds) * 1000);
};

/** A short, stable label for why a run failed or was held back by a limit. */
function reasonLabel(event: string, reason: string) {
	const limit = /estimated cost limit/i.test(reason)
		? "cost limit"
		: /quota|usage limit|rate limit/i.test(reason)
			? "provider limit"
			: undefined;
	if (event === "run-failed")
		return `${event}: ${limit ?? /^([a-z_]+ at [a-z_]+)/i.exec(reason)?.[1] ?? "other"}`;
	return limit && (event === "skipped" || event === "deferred")
		? `${event}: ${limit}`
		: undefined;
}

function increment(counts: Record<string, number>, key: string) {
	counts[key] = (counts[key] ?? 0) + 1;
}

export class RunnerThroughput {
	private hours = new Map<number, RunnerThroughputSnapshot>();
	private sent = new Map<number, number>();
	private awake?: { wake: string; at: number; nextSlot: number };

	private bucket(at: number) {
		const hour = Math.floor(at / RUNNER_HOUR_MS) * RUNNER_HOUR_MS;
		let bucket = this.hours.get(hour);
		if (!bucket) {
			bucket = {
				hour,
				revision: 0,
				awakeMask: EMPTY_RUNNER_AWAKE_MASK,
				events: {},
				outcomes: {},
				workTypes: {},
				skipReasons: {},
				deferralReasons: {},
				routes: {},
			};
			this.hours.set(hour, bucket);
			const oldest = Math.min(...this.hours.keys());
			if (this.hours.size > MAX_PENDING_HOURS) {
				this.hours.delete(oldest);
				this.sent.delete(oldest);
			}
		}
		bucket.revision++;
		return bucket;
	}

	private recordMinute(at: number, event: string, reason = "") {
		const window = RunnerWindowEventSchema.safeParse(event);
		const wait =
			event === "checkout-prepared"
				? {
						worktreeLockWaitMs: lockWait(reason, "worktree"),
						sourceLockWaitMs: lockWait(reason, "source"),
					}
				: undefined;
		const label = reasonLabel(event, reason);
		if (!window.success && !wait && !label) return;
		const bucket = this.bucket(at);
		const key = String(Math.floor((at % RUNNER_HOUR_MS) / RUNNER_MINUTE_MS));
		const minute = ((bucket.minutes ??= {})[key] ??= {
			events: {},
			reasons: {},
		});
		if (window.success) increment(minute.events, window.data);
		if (label) {
			const known =
				Object.hasOwn(minute.reasons, label) ||
				Object.keys(minute.reasons).length < MAX_MINUTE_REASONS;
			increment(minute.reasons, known ? label : "other");
		}
		if (wait)
			for (const field of ["worktreeLockWaitMs", "sourceLockWaitMs"] as const)
				minute[field] = Math.max(minute[field] ?? 0, wait[field]);
	}

	record(at: number, event: string, reason?: string, admission?: Admission) {
		if (!/macOS dark wake/i.test(reason ?? ""))
			this.recordMinute(at, event, reason);
		const kind = RunnerEventSchema.safeParse(
			event === "request-skipped"
				? "skipped"
				: /^(?:request|not-before|auto-selection|preparation|admission-recovery|settlement(?:-proof)?)-deferred$/.test(
							event,
					  )
					? "deferred"
					: event,
		);
		if (!kind.success || /macOS dark wake/i.test(reason ?? "")) return;
		const bucket = this.bucket(at);
		increment(bucket.events, kind.data);
		if (kind.data === "settled")
			increment(
				bucket.outcomes,
				RunnerOutcomeSchema.safeParse(reason).data ?? "other",
			);
		if (kind.data === "skipped" || kind.data === "deferred") {
			const code =
				holdReasons.find(([, match]) => match.test(reason ?? ""))?.[0] ??
				"other";
			increment(
				kind.data === "skipped" ? bucket.skipReasons : bucket.deferralReasons,
				code,
			);
		}
		if (kind.data === "admitted" && admission) {
			const prefix = /^(check|fix|follow[ -]?up)\s*[:—–-]/i
				.exec(admission.title.trim())?.[1]
				?.toLowerCase();
			const reviewStep = admission.reviewStep;
			const workType =
				reviewStep === "check" || reviewStep === "fix"
					? reviewStep
					: prefix === "check" || prefix === "fix"
						? prefix
						: prefix
							? "follow_up"
							: "new";
			increment(bucket.workTypes, workType);
			const tier =
				routingTierSchema.safeParse(admission.tier).data ?? "unknown";
			const provider = /^[\w.-]{1,80}$/.test(admission.provider)
				? admission.provider
				: "unknown";
			const route = `${tier}/${provider}`;
			increment(
				bucket.routes,
				Object.hasOwn(bucket.routes, route) ||
					Object.keys(bucket.routes).length < 31
					? route
					: "unknown/other",
			);
		}
	}

	observePower(at: number, wake: string | null) {
		if (wake === null) {
			this.awake = undefined;
			return;
		}
		const prior = this.awake;
		if (
			prior?.wake !== wake ||
			at <= prior.at ||
			at - prior.at > 2 * RUNNER_AWAKE_SLOT_MS
		) {
			this.awake = { wake, at, nextSlot: Math.ceil(at / RUNNER_AWAKE_SLOT_MS) };
			return;
		}
		// Record only whole slots bracketed by awake samples in one wake period.
		// Every lane uses the same UTC slots so overlapping lanes can be unioned.
		const end = Math.floor(at / RUNNER_AWAKE_SLOT_MS);
		for (let slot = prior.nextSlot; slot < end; slot++) {
			const bucket = this.bucket(slot * RUNNER_AWAKE_SLOT_MS);
			const bit = BigInt(slot % (RUNNER_HOUR_MS / RUNNER_AWAKE_SLOT_MS));
			bucket.awakeMask = (BigInt(`0x${bucket.awakeMask}`) | (1n << bit))
				.toString(16)
				.padStart(RUNNER_AWAKE_MASK_LENGTH, "0");
		}
		prior.at = at;
		prior.nextSlot = Math.max(prior.nextSlot, end);
	}

	pending(at: number) {
		return [...this.hours.values()]
			.filter(
				({ hour, revision }) =>
					at - hour < 48 * RUNNER_HOUR_MS &&
					revision > (this.sent.get(hour) ?? 0),
			)
			.map((bucket) => structuredClone(bucket));
	}

	acknowledge(hours: RunnerThroughputSnapshot[]) {
		for (const { hour, revision } of hours)
			if (this.hours.has(hour)) this.sent.set(hour, revision);
	}
}

async function wakePeriod(darkWake: () => boolean | Promise<boolean>) {
	if (process.platform !== "darwin") return "running";
	// Sleep between samples (even if both were fully awake) changes kern.waketime.
	const result = await laneCommand(
		"/usr/sbin/sysctl",
		["-n", "kern.waketime"],
		{ timeout: 2_000 },
	);
	const wake = /^\{ sec = \d+, usec = \d+ \}/.exec(result.stdout)?.[0];
	return result.status === 0 && wake && !(await darkWake()) ? wake : null;
}

export function startRunnerThroughput(
	data: RunnerThroughput,
	machineName: string,
	scope: string[],
	darkWake: () => boolean | Promise<boolean>,
	signal: AbortSignal,
	reportError: (reason: string) => void,
) {
	const reporter = createLaneReporter("dispatcher.report_runner_throughput");
	const sourceId = crypto.randomUUID();
	let sampling = false;
	let reporting = false;
	let lastReport = Date.now();
	let failures = 0;
	let failingSince = 0;
	let failureLogged = false;
	const reportFailed = (error: unknown) => {
		const now = Date.now();
		if (failures++ === 0) failingSince = now;
		if (
			failureLogged ||
			failures < FAILURES_BEFORE_LOG ||
			now - failingSince < FAILING_MS_BEFORE_LOG
		)
			return;
		failureLogged = true;
		reportError(
			`${failures} reports failed since ${new Date(failingSince).toISOString()}: ${errorMessageText(error) || "unknown error"}`,
		);
	};
	const sample = async () => {
		if (sampling || signal.aborted) return;
		sampling = true;
		try {
			const wake = await wakePeriod(darkWake);
			const now = Date.now();
			if (signal.aborted) return;
			data.observePower(now, wake);
			if (wake === null || reporting || now - lastReport < REPORT_MS) return;
			lastReport = now;
			const hours = data.pending(now);
			if (!hours.length) return;
			reporting = true;
			void reporter
				.report({ machineName, sourceId, hours }, scope)
				.then(() => {
					data.acknowledge(hours);
					failures = 0;
					failureLogged = false;
				}, reportFailed)
				.finally(() => {
					reporting = false;
				});
		} finally {
			sampling = false;
		}
	};
	const tick = () =>
		void sample().catch((error) =>
			reportError(`sampling failed: ${errorMessageText(error)}`),
		);
	const timer = setInterval(tick, RUNNER_AWAKE_SLOT_MS);
	timer.unref();
	signal.addEventListener(
		"abort",
		() => {
			clearInterval(timer);
			void reporter.close().catch(() => {});
		},
		{ once: true },
	);
	tick();
}
