import type { HomeAttachmentPart } from "./attachment-content";
import type { KernelContext } from "./context-assembly";
import type { SelectedKernelModel } from "./llm";
import { type IdleAbort, withIdleAbort } from "./llm-guard";
import type { RouteChoice } from "./route-decision";
import type { KernelRouteHedge, PlanKernelRouteResult } from "./route-planner";
import type { streamRoutePlan } from "./route-streams";

const STREAM_SETTLE_BOUND_MS = 2_000;

export async function awaitWithSettleBound<T>(
	promise: PromiseLike<T>,
	message: string,
): Promise<T> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() => reject(new Error(message)),
					STREAM_SETTLE_BOUND_MS,
				);
			}),
		]);
	} finally {
		clearTimeout(timer);
	}
}

/** The request lost the hedge race and was aborted; never surfaced as a provider failure. */
export class HedgeLostError extends Error {
	constructor(lane?: HedgeLane) {
		super(
			`[kernel] route stream${lane ? ` (${lane})` : ""} lost the hedge race`,
		);
	}
}

type HedgeLane = "primary" | "hedge";

interface HedgeLaneState {
	lane: HedgeLane;
	model: SelectedKernelModel;
	idle: IdleAbort;
	controller: AbortController;
	firstPartialMs: number | null;
	promise: Promise<PlanKernelRouteResult | null>;
}

/**
 * The route stream with a single hedge against provider time-to-first-token
 * variance. The primary request starts at once. If it has produced no partial
 * object by `hedgeAfterMs`, one identical second request starts (same prompt,
 * same model, same session affinity via `model.forOperation()`, so it hits the
 * prompt cache). The first request to yield a partial wins; the other is
 * aborted immediately and its sinks never fire, so the operator sees exactly
 * one stream. The hedge never fires when the primary yields a partial or
 * settles (success or failure) before the deadline, so a fast failure such as
 * a billing denial is never doubled.
 *
 * Accounting: each lane is admitted and metered on its own
 * (`forOperation()` gives the hedge its own execution attempt array, so the two
 * execution ids never share a usage receipt). The winner's attempts become the
 * turn's; the loser's attempt is kept out of them and reported on the
 * {@link KernelRouteHedge} record instead, with any tokens the provider
 * reported before the abort. The loser's reservation stays unsettled like any
 * other aborted call.
 */
export function hedgedRouteStream(input: {
	streamRoutePlan: typeof streamRoutePlan;
	routeChoice?: RouteChoice;
	images?: (string | HomeAttachmentPart)[];
	content: string;
	context: KernelContext;
	model: SelectedKernelModel;
	onAnswerDelta: (delta: string) => void;
	onRationaleDelta?: (delta: string) => void;
	retry?: boolean;
	streamIdleMs: number;
	abortSignal?: AbortSignal;
	span: Record<string, string>;
	hedgeAfterMs: number;
	organizationId?: string;
}): {
	run: () => Promise<PlanKernelRouteResult | null>;
	/** Whether the decisive lane's idle guard tripped (the stall class). */
	idleTimedOut: () => boolean;
} {
	const { model, hedgeAfterMs, streamRoutePlan } = input;
	let winner: HedgeLane | null = null;
	const lanes: Partial<Record<HedgeLane, HedgeLaneState>> = {};
	const claim = (lane: HedgeLane): boolean => {
		if (winner === null) {
			winner = lane;
			const loser = lanes[lane === "primary" ? "hedge" : "primary"];
			loser?.controller.abort(new HedgeLostError(loser.lane));
			return true;
		}
		return winner === lane;
	};
	const startLane = (
		lane: HedgeLane,
		laneModel: SelectedKernelModel,
		onFirstPartial?: () => void,
	): HedgeLaneState => {
		const idle = withIdleAbort(
			input.streamIdleMs,
			`[kernel] route streamObject${lane === "hedge" ? " (hedge)" : ""}`,
		);
		const controller = new AbortController();
		const startedAt = Date.now();
		const state: HedgeLaneState = {
			lane,
			model: laneModel,
			idle,
			controller,
			firstPartialMs: null,
			promise: Promise.resolve(null),
		};
		state.promise = streamRoutePlan({
			images: input.images,
			content: input.content,
			context: input.context,
			retry: input.retry,
			routeChoice: input.routeChoice,
			model: laneModel,
			idle,
			signal: AbortSignal.any([
				idle.signal,
				controller.signal,
				...(input.abortSignal ? [input.abortSignal] : []),
			]),
			span: input.span,
			onFirstPartial: () => {
				state.firstPartialMs = Date.now() - startedAt;
				const won = claim(lane);
				if (won) onFirstPartial?.();
				return won;
			},
			// Only the winner reaches the operator; the loser is aborted on its
			// first partial at the latest, and never emits.
			onAnswerDelta: (delta) => {
				if (winner === lane) input.onAnswerDelta(delta);
			},
			...(input.onRationaleDelta
				? {
						onRationaleDelta: (delta: string) => {
							if (winner === lane) input.onRationaleDelta?.(delta);
						},
					}
				: {}),
		}).finally(() => idle.clear());
		return state;
	};
	const decisive = (): HedgeLaneState | undefined => lanes[winner ?? "primary"];

	return {
		idleTimedOut: () => decisive()?.idle.timedOut ?? false,
		async run() {
			// The primary's attempts live in the shared array the turn reports;
			// everything at or past this index belongs to this pass.
			const attempts = model.attempts;
			const primaryStart = attempts.length;
			let primaryFirstPartial = (): void => {};
			const firstPartial = new Promise<"partial">((resolve) => {
				primaryFirstPartial = () => resolve("partial");
			});
			const primary = startLane("primary", model, () => primaryFirstPartial());
			lanes.primary = primary;
			const record: KernelRouteHedge = {
				fired: false,
				afterMs: hedgeAfterMs,
				winner: "primary",
				loserTokens: null,
				loserExecutionId: null,
				primaryFirstPartialMs: null,
				hedgeFirstPartialMs: null,
			};
			const finish = (result: PlanKernelRouteResult | null) => {
				record.primaryFirstPartialMs = primary.firstPartialMs;
				record.hedgeFirstPartialMs = lanes.hedge?.firstPartialMs ?? null;
				if (result) result.hedge = record;
				return result;
			};

			if (hedgeAfterMs <= 0) return finish(await primary.promise);

			let deadline: ReturnType<typeof setTimeout> | undefined;
			const outcome = await Promise.race([
				firstPartial,
				primary.promise.then(
					() => "settled" as const,
					() => "settled" as const,
				),
				new Promise<"deadline">((resolve) => {
					deadline = setTimeout(() => resolve("deadline"), hedgeAfterMs);
				}),
			]).finally(() => clearTimeout(deadline));
			if (outcome !== "deadline" || (winner as HedgeLane | null) !== null)
				return finish(await primary.promise);

			// No partial within the deadline: one identical request, own admission.
			record.fired = true;
			const hedge = startLane("hedge", model.forOperation());
			lanes.hedge = hedge;
			const [primaryOutcome, hedgeOutcome] = await Promise.allSettled([
				primary.promise,
				hedge.promise,
			]);
			// `winner` is assigned inside `claim`, which control-flow narrowing
			// cannot see from here.
			const decidedLane = (winner as HedgeLane | null) ?? "primary";
			record.winner = decidedLane;
			const decided = decidedLane === "hedge" ? hedgeOutcome : primaryOutcome;
			// The loser's attempt leaves the turn's usage; the winner's stays (and,
			// when the hedge won, moves into the shared array the turn reports).
			const loserAttempts =
				decidedLane === "hedge"
					? attempts.splice(primaryStart, attempts.length - primaryStart)
					: [...hedge.model.attempts];
			if (decidedLane === "hedge") attempts.push(...hedge.model.attempts);
			const loser = loserAttempts.at(-1);
			record.loserExecutionId = loser?.executionId ?? null;
			record.loserTokens = loser?.usage
				? {
						input: loser.usage.inputTokens,
						output: loser.usage.outputTokens,
					}
				: null;
			record.primaryFirstPartialMs = primary.firstPartialMs;
			record.hedgeFirstPartialMs = hedge.firstPartialMs;
			console.info("[kernel.route.hedge]", {
				component: "kernel.route_planner",
				event: "route_hedge_fired",
				organizationId: input.organizationId ?? null,
				...record,
				winnerSettled: decided.status === "fulfilled",
			});
			if (decided.status === "fulfilled") return finish(decided.value);
			// Both failed, or the winner failed after winning: the original
			// (primary) error surfaces when no lane produced a partial; a winner's
			// own failure is reported as that lane's error, as a single stream's
			// would be.
			throw primaryOutcome.status === "rejected" &&
				(winner as HedgeLane | null) === null
				? primaryOutcome.reason
				: decided.reason;
		},
	};
}
