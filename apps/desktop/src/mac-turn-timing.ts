import type { MissingEffect } from "./mac-frames";

const stages = [
	"screenSetup",
	// Parts of screenSetup: asking for the screen, its first frame, and
	// moving the bar out of the way.
	"setupShare",
	"setupStream",
	"setupRoom",
	"transcription",
	"frameWait",
	"freshness",
	"capture",
	"encode",
	"plan",
	"discardedPlan",
	"completionCheck",
	"correction",
	"review",
	"dispatch",
	"sending",
] as const;
type Stage = (typeof stages)[number];

const results = [
	"reportedDone",
	"wrongWindow",
	"localTimeout",
	"localConnection",
	"localIncomplete",
	"localHttpError",
	"localEmpty",
	"localMalformed",

	"stopped",
	"interrupted",
	"reviewExpired",
	"declined",
	"frameTimeout",
	"requestTimeout",
	"firstStepTimeout",
	"other",
] as const;
type Result = (typeof results)[number];

const missingEffects: readonly MissingEffect[] = [
	"noActionSent",
	"unknownTargetBounds",
	"noFrameBeforeSend",
	"noFrameAfterSend",
	"frameSizeChanged",
	"noVisibleChange",
];

/** Endings that only the page decides. It may report these and no other step. */
export const macPageEndings = [
	"screenKeptChanging",
	"screenCheckFailed",
	"screenWaitEnded",
	"stuckRepeating",
	"stepLimit",
	"answeredWithoutAction",
] as const;

/** Where a turn got to, as fixed codes. */
const steps = [
	// No plan to act on.
	"notAdmitted",
	"planAborted",
	"planFailed",
	"plannerBlocked",
	"plannerDone",
	"plannerInvalid",
	"plannerReply",
	"guide",
	"wait",
	"alreadyDone",
	"stopRequested",
	// The plan was refused before it could be sent.
	"inputMonitoringOff",
	"backgroundUnsupported",
	"waitEnded",
	"windowNotVisible",
	"tedixInFront",
	"windowHidden",
	"noteUnavailable",
	"appNotVisible",
	"browserNotInFront",
	"controlBarMoved",
	"foregroundChanged",
	"windowChanged",
	"cursorMoved",
	"outsideWindow",
	"partialRequest",
	"otherDisplay",
	"screenRecordingOff",
	"targetUnavailable",
	"wrongControl",
	"sourceDiffers",
	"repeatHeld",
	"goingRound",
	"coverHeld",
	"appNotControlled",
	"otherApp",
	"manualSwitchNeeded",
	"scheduleUnavailable",
	// An action was planned, then this happened to it.
	"actionPlanned",
	"planDropped",
	"reviewExpired",
	"correctionOpen",
	"noMatchingRequest",
	"approvalExpired",
	"cancelled",
	"accessibilityOff",
	"alertShowing",
	"targetMoved",
	"screenChanged",
	"targetChanged",
	"keyboardElsewhere",
	"toolbarBlocked",
	"scheduleMissed",
	"switchFailed",
	"unverified",
	"unconfirmed",
	"completedLocally",
	"sent",
	...macPageEndings,
] as const;
export type MacTurnStep = (typeof steps)[number];

// The renderer's fixed trace events that end a task.
const interruptions = [
	"speech-onset",
	"typed-correction",
	"draft-revision",
	"takeover",
	"mute",
	"declined",
	"repeat-stopped",
] as const;

const approvals = ["automatic", "once", "task"] as const;

const maxSamples = 512;
const maxMs = 30 * 60_000;

export const macTurnTimingPrefix = "Control Mac turn timing: ";

export type MacPlanTiming = {
	readyAt?: number;
	freshnessMs: number;
	completionMs: number;
};

/**
 * What the main process saw of one turn. It holds codes and numbers only, so a
 * turn that sends nothing still says why. `now` is the capture's clock.
 */
export function macTurnLedger(
	now = () => performance.timeOrigin + performance.now(),
) {
	const empty = () => ({
		lastStep: null as MacTurnStep | null,
		interruption: null as (typeof interruptions)[number] | null,
		approval: null as (typeof approvals)[number] | null,
		captureAgeMs: null as number | null,
		discardReasons: {} as Partial<Record<MacTurnStep, number>>,
	});
	let turn = empty();
	let task: unknown;
	let capturedAt: number | undefined;
	const age = () => {
		if (capturedAt === undefined) return;
		const ms = Math.round(now() - capturedAt);
		if (ms >= 0 && ms <= maxMs) turn.captureAgeMs = ms;
	};
	const reset = () => {
		turn = empty();
		task = capturedAt = undefined;
	};
	return {
		/** A plan was asked for, from a picture taken at `captured`. */
		plan(taskId: unknown, captured: unknown) {
			if (task !== taskId) reset();
			task = taskId;
			capturedAt = typeof captured === "number" ? captured : undefined;
			turn.captureAgeMs = null;
		},
		/** A plan that fails because it was aborted, as by Stop, did not fail. */
		step(step: MacTurnStep, signal?: AbortSignal) {
			turn.lastStep =
				step === "planFailed" && signal?.aborted ? "planAborted" : step;
			age();
		},
		/** This plan is thrown away and another is asked for. */
		discard(step: MacTurnStep) {
			turn.lastStep = step;
			turn.discardReasons[step] = (turn.discardReasons[step] ?? 0) + 1;
		},
		approve(decision: unknown) {
			turn.approval = approvals.find((item) => item === decision) ?? null;
		},
		/** Other trace events are not interruptions and are ignored. */
		event(name: string) {
			turn.interruption =
				interruptions.find((item) => item === name) ?? turn.interruption;
		},
		/** The turn is over: hand out what was seen and start afresh. */
		take() {
			const seen = turn;
			reset();
			return seen;
		},
	};
}

export function macTurnTiming(now = () => performance.now()) {
	const start = now();
	const samples: [Stage, number, number][] = [];
	let firstPlanMs: number | null = null;
	let firstSentMs: number | null = null;
	let firstEffectMs: number | null = null;
	let missingEffect: (() => MissingEffect) | undefined;
	const elapsed = (at: number) => Math.max(0, Math.round(at - start));
	const sample = (stage: Stage, at: number, ms: number) => {
		if (samples.length < maxSamples)
			samples.push([stage, elapsed(at), Math.round(ms)]);
	};
	return {
		stage(stage: Stage) {
			const at = now();
			return () => {
				sample(stage, at, now() - at);
			};
		},
		plan() {
			const at = now();
			return (timing?: MacPlanTiming) => {
				const end = now();
				const completion = timing?.completionMs ?? 0;
				const freshness = timing?.freshnessMs ?? 0;
				const planning = Math.max(0, end - at - completion - freshness);
				sample("plan", at, planning);
				if (completion) sample("completionCheck", end - completion, completion);
				if (freshness) sample("freshness", end - freshness, freshness);
				if (timing?.readyAt !== undefined)
					firstPlanMs ??= elapsed(timing.readyAt - performance.timeOrigin);
				return () => sample("discardedPlan", at, planning);
			};
		},
		hasSent() {
			return firstSentMs !== null;
		},
		sent(at: number, sendingMs: number) {
			sample("sending", at, sendingMs);
			firstSentMs ??= elapsed(at);
		},
		effect(at: number) {
			if (firstSentMs !== null && elapsed(at) >= firstSentMs)
				firstEffectMs ??= elapsed(at);
		},
		explainMissingEffect(reason: () => MissingEffect) {
			missingEffect = reason;
		},
		report(result: Result) {
			return {
				result,
				totalMs: elapsed(now()),
				firstPlanMs,
				firstSentMs,
				firstEffectMs,
				firstEffectMissing:
					firstEffectMs === null ? (missingEffect?.() ?? "noActionSent") : null,
				samples,
			};
		},
	};
}

/** Rebuild from a fixed vocabulary. IPC may never put user content in this log. */
export function safeMacTurnTiming(value: unknown) {
	if (!value || typeof value !== "object") return;
	const {
		result,
		totalMs,
		firstPlanMs = null,
		firstSentMs = null,
		firstEffectMs = null,
		firstEffectMissing,
		samples,
		lastStep,
		interruption,
		approval,
		captureAgeMs,
		discardReasons,
	} = value as Record<string, unknown>;
	const duration = (n: unknown): n is number =>
		typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= maxMs;
	if (!duration(totalMs)) return;
	const milestone = (n: unknown): n is number | null =>
		n === null || (duration(n) && n <= totalMs);
	if (
		!results.some((item) => item === result) ||
		!milestone(firstPlanMs) ||
		!milestone(firstSentMs) ||
		!milestone(firstEffectMs) ||
		(firstEffectMs !== null &&
			(firstSentMs === null || firstEffectMs < firstSentMs)) ||
		!Array.isArray(samples) ||
		samples.length > maxSamples
	)
		return;
	// Earlier builds did not include a reason. Never pass arbitrary IPC text through.
	const reason = missingEffects.find((item) => item === firstEffectMissing);
	const checked: [Stage, number, number][] = [];
	const totals = {
		plan: 0,
		freshness: 0,
		discardedPlan: 0,
		sending: 0,
		frameWait: 0,
		completionCheck: 0,
	};
	let discardedPlans = 0;
	for (const entry of samples) {
		if (!Array.isArray(entry) || entry.length !== 3) return;
		const [stage, at, ms] = entry;
		const name = stages.find((item) => item === stage);
		if (!name || !duration(at) || !duration(ms) || at + ms > totalMs + 1)
			return;
		checked.push([name, at, ms]);
		if (name in totals) totals[name as keyof typeof totals] += ms;
		if (name === "discardedPlan") discardedPlans++;
	}
	const step = steps.find((item) => item === lastStep) ?? null;
	const discards: Partial<Record<MacTurnStep, number>> = {};
	if (discardReasons && typeof discardReasons === "object")
		for (const name of steps) {
			const count = (discardReasons as Record<string, unknown>)[name];
			if (duration(count)) discards[name] = count;
		}
	return {
		result,
		totalMs,
		noInputReason: firstSentMs === null ? (step ?? "notPlanned") : null,
		lastStep: step,
		interruption: interruptions.find((item) => item === interruption) ?? null,
		approval: approvals.find((item) => item === approval) ?? null,
		captureAgeMs: duration(captureAgeMs) ? captureAgeMs : null,
		discardReasons: discards,
		firstPlanMs,
		firstSentMs,
		firstEffectMs,
		firstEffectMissing:
			firstEffectMs === null
				? (reason ?? (firstSentMs === null ? "noActionSent" : "notRecorded"))
				: null,
		planningMs: totals.plan,
		freshnessMs: totals.freshness,
		discardedPlanMs: totals.discardedPlan,
		discardedPlans,
		sendingMs: totals.sending,
		frameWaitMs: totals.frameWait,
		completionCheckMs: totals.completionCheck,
		samples: checked,
	};
}
