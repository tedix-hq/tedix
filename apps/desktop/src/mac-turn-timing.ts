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

const maxSamples = 512;
const maxMs = 30 * 60_000;

export const macTurnTimingPrefix = "Control Mac turn timing: ";

export type MacPlanTiming = {
	readyAt?: number;
	freshnessMs: number;
	completionMs: number;
};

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
	return {
		result,
		totalMs,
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
