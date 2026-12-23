import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { tracedAi } from "../../../lib/traced-ai";
import { type HomeAttachmentPart, homeModelPrompt } from "./attachment-content";
import type { KernelContext } from "./context-types";
import { kernelSpanContext } from "./gateway-attribution";
import type { SelectedKernelModel } from "./llm";
import {
	type IdleAbort,
	KERNEL_STREAM_IDLE_TIMEOUT_MS,
	withIdleAbort,
} from "./llm-guard";
import type { RouteChoice } from "./route-decision";
import {
	MAX_OUTPUT_TOKENS,
	ROUTE_PROVIDER_OPTIONS,
	routeOutput,
} from "./route-generation";
import type {
	PlanKernelRouteArgs,
	PlanKernelRouteResult,
} from "./route-planner-types";
import {
	answerInstruction,
	answerSystemPrompt,
	buildRouteModelPrompt,
	isLocalRouteModel,
	buildUserPrompt,
	routeSampling,
	routeSystemPrompt,
	routeVersionPrompt,
} from "./route-prompt";
import { azureTraceInput, shapeRouteUsage } from "./route-usage";
import { getRouterVersion } from "./router-version";

const STREAM_SETTLE_BOUND_MS = 2_000;

async function awaitWithSettleBound<T>(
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

/** An expected abort after another request wins the hedge race. */
export class HedgeLostError extends Error {
	constructor(lane?: string) {
		super(
			`[kernel] route stream${lane ? ` (${lane})` : ""} lost the hedge race`,
		);
	}
}

/**
 * The Home answer stream ended before its answer did: the model hit its
 * output limit, the step limit, or produced no text. Text streamed before that
 * (a preamble such as "I'll read the app files first") is not an answer.
 */
export class HomeAnswerIncompleteError extends Error {
	override readonly name = "HomeAnswerIncompleteError";
	readonly finishReason: string;
	constructor(finishReason: string) {
		super(`Incomplete Home answer stream (finish: ${finishReason})`);
		this.finishReason = finishReason;
	}
}

export function isHomeAnswerIncompleteError(error: unknown): boolean {
	return (
		error instanceof HomeAnswerIncompleteError ||
		(error instanceof Error && error.name === "HomeAnswerIncompleteError")
	);
}

/** The route stream ended without a single partial object. */
export class EmptyRouteStreamError extends Error {
	constructor(cause: unknown) {
		super("[kernel] route stream produced no object", { cause });
	}
}

export async function streamRoutePlan(args: {
	routeChoice?: RouteChoice;
	images?: (string | HomeAttachmentPart)[];
	content: string;
	context: KernelContext;
	model: SelectedKernelModel;
	retry?: boolean;
	onAnswerDelta: (delta: string) => void;
	/** Provisional-rationale sink — display only, every route (see
	 * {@link PlanKernelRouteArgs.onRationaleDelta}). */
	onRationaleDelta?: (delta: string) => void;
	/**
	 * Called once, on the first partial object, before any sink. Returning
	 * `false` means this request lost the hedge race: the pass stops at once
	 * and rejects with {@link HedgeLostError}, so nothing from it is emitted.
	 */
	onFirstPartial?: () => boolean;
	/** Idle-abort guard — reset on each partial; aborts only on a stall. */
	idle: IdleAbort;
	/**
	 * The signal actually handed to `streamText`. Defaults to `idle.signal`;
	 * callers combine it with an operator abort signal via `AbortSignal.any`
	 * so a mid-stream cancel stops the request without disturbing the idle
	 * timer's own bookkeeping (`idle.reset()`/`idle.timedOut` still track the
	 * idle bound specifically).
	 */
	signal?: AbortSignal;
	/** GenAI span identity for this turn (see `kernelSpanContext`). */
	span: Record<string, string>;
}): Promise<PlanKernelRouteResult | null> {
	const {
		model,
		onAnswerDelta,
		onRationaleDelta,
		onFirstPartial,
		idle,
		signal,
	} = args;
	const modelPrompt = buildRouteModelPrompt(args, args.retry);
	const requestTrace = azureTraceInput(model, modelPrompt);
	// streamText reports a provider error through onError and still settles its
	// output from the text so far; the provider error is the cause to keep.
	const streamFailure: { error?: unknown } = {};
	const result = tracedAi.streamText({
		model: model.model,
		output: routeOutput(args.routeChoice, isLocalRouteModel(model)),
		instructions: routeSystemPrompt(model),
		runtimeContext: args.span,
		telemetry: { functionId: "kernel.route_plan.stream" },
		...modelPrompt,
		maxOutputTokens: MAX_OUTPUT_TOKENS,
		providerOptions: ROUTE_PROVIDER_OPTIONS,
		...routeSampling(model),
		abortSignal: signal ?? idle.signal,
		maxRetries: 0,
		// The SDK default logs every stream error; a request aborted because it
		// lost the hedge race is an expected outcome, not one.
		onError: ({ error }) => {
			if (!("error" in streamFailure)) streamFailure.error = error;
			if (!(error instanceof HedgeLostError))
				console.error("[kernel.route-planner] model stream error", {
					exception: safeExceptionTopology(error),
				});
		},
	});

	// Track the last-emitted prefix so we only emit monotonic forward extensions.
	// If a partial answer doesn't start with what we already emitted (the model
	// regenerated earlier text), we skip it silently.
	let emittedPrefix = "";
	// Same monotonic-prefix rule for the provisional rationale line. On routes
	// where `answer` stays null for the whole pass (delegate_tedi, propose_tool_write,
	// run_workflow, ask_human) this is the only thing that reaches the operator
	// while the planner thinks. Display only — the settled route supersedes it.
	let emittedRationalePrefix = "";
	let partials = 0;

	for await (const partial of result.partialOutputStream) {
		partials += 1;
		// Forward progress — re-arm the idle deadline so a healthy slow stream
		// never aborts; only a stalled one does.
		idle.reset();
		// The hedge race is decided on the first partial; a losing request stops
		// here, before any sink, so its text never reaches the operator.
		if (partials === 1 && onFirstPartial && !onFirstPartial()) {
			signal?.throwIfAborted();
			throw new HedgeLostError();
		}
		const rationale = partial.rationale ?? partial.details?.rationale;
		if (onRationaleDelta && typeof rationale === "string") {
			// Forward extensions only: a regenerated prefix is skipped silently,
			// exactly like the answer path — never re-emit text already shown.
			if (
				rationale.length > emittedRationalePrefix.length &&
				rationale.startsWith(emittedRationalePrefix)
			) {
				const suffix = rationale.slice(emittedRationalePrefix.length);
				emittedRationalePrefix = rationale;
				try {
					onRationaleDelta(suffix);
				} catch {
					// Advisory delivery only — a sink error must never break the stream.
				}
			}
		}
		// Answer text is held back until routeKind reads answer_in_home. Some
		// models write answer before routeKind; the text accumulates in the
		// partial and flushes as one suffix once the route is known, and a
		// delegation preview never reaches the operator.
		const answer =
			(args.routeChoice?.routeKind ?? partial.routeKind) === "answer_in_home" &&
			typeof partial.answer === "string"
				? partial.answer
				: null;
		// Whitespace-only text is not an answer yet (an empty route answer gets
		// the tool-free pass instead); wait for content.
		if (!answer?.trim() || answer.length <= emittedPrefix.length) continue;
		if (!answer.startsWith(emittedPrefix)) continue;

		const suffix = answer.slice(emittedPrefix.length);
		emittedPrefix = answer;
		try {
			onAnswerDelta(suffix);
		} catch {
			// Advisory delivery only — a sink error must never break the stream.
		}
	}

	// Await the output first: if the stream produced no valid object this rejects
	// and propagates to the caller without another inference pass.
	// Settle bound: a body that errors mid-stream (vs closing early) never emits
	// a finish chunk, so the SDK leaves `result.output` permanently unsettled —
	// and the idle guard cannot help because the request is already over. The
	// stream is complete at this point, so the object either settles promptly or
	// never will; bound the wait and let the bound reject as a stream-content
	// failure rather than leaving the turn running indefinitely.
	let object: Awaited<typeof result.output>;
	try {
		if ("error" in streamFailure) throw streamFailure.error;
		object = await awaitWithSettleBound(
			result.output,
			"[kernel] route stream output never settled after stream end",
		);
	} catch (error) {
		if (partials === 0) throw new EmptyRouteStreamError(error);
		throw error;
	}
	// Usage is advisory — if its promise shares the unsettled fate, degrade to
	// undefined (shapeRouteUsage tolerates it) rather than discarding the plan.
	const [usage, routerVersion] = await Promise.all([
		awaitWithSettleBound<unknown>(result.usage, "usage").catch(() => undefined),
		getRouterVersion(routeVersionPrompt(args.routeChoice)),
	]);
	return {
		...object,
		routerVersion,
		usage: shapeRouteUsage(usage, model),
		traceInput: requestTrace,
		hedge: null,
	};
}

/**
 * A tool-free answer stream after routing, for the Auto Router turns whose
 * route pass carried no usable answer. Same system prompt and prompt prefix as
 * the route pass; only the tail instruction differs.
 */
export async function streamHomeAnswer(
	args: PlanKernelRouteArgs,
	model: SelectedKernelModel,
	decision: PlanKernelRouteResult,
): Promise<void> {
	const idle = withIdleAbort(
		args.streamIdleMs ?? KERNEL_STREAM_IDLE_TIMEOUT_MS,
		"[kernel] Home answer stream",
	);
	const signal = args.abortSignal
		? AbortSignal.any([idle.signal, args.abortSignal])
		: idle.signal;
	try {
		signal.throwIfAborted();
		const result = tracedAi.streamText({
			model: model.model,
			instructions: answerSystemPrompt(model),
			...homeModelPrompt(
				buildUserPrompt(args.content, args.context, answerInstruction(model)),
				args.images,
				args.context.history,
			),
			maxOutputTokens: MAX_OUTPUT_TOKENS,
			providerOptions: ROUTE_PROVIDER_OPTIONS,
			...routeSampling(model),
			maxRetries: 0,
			abortSignal: signal,
			runtimeContext: kernelSpanContext({
				...args.gatewayContext,
				organizationId:
					args.organizationId ?? args.gatewayContext?.organizationId,
				source: "home_answer",
			}),
		});
		let answer = "";
		for await (const part of result.stream) {
			idle.reset();
			signal.throwIfAborted();
			if (part.type === "error") throw part.error;
			if (part.type === "abort")
				throw baseErrorConstructors.SERVICE_UNAVAILABLE({
					message: "Home answer stream aborted",
				});
			if (part.type !== "text-delta") continue;
			answer += part.text;
			try {
				args.onAnswerDelta?.(part.text);
			} catch {
				/* Advisory delivery only. */
			}
		}
		signal.throwIfAborted();
		const finish = await awaitWithSettleBound(
			result.finishReason,
			"Home answer finish did not settle",
		);
		if (finish !== "stop" || !answer.trim())
			throw new HomeAnswerIncompleteError(finish);
		const usage = shapeRouteUsage(
			await awaitWithSettleBound(
				result.usage,
				"Home answer usage did not settle",
			),
			model,
		);
		const sum = (a: number | null, b: number | null) =>
			a === null || b === null ? null : a + b;
		decision.usage = {
			...usage,
			inputTokens: sum(decision.usage.inputTokens, usage.inputTokens),
			outputTokens: sum(decision.usage.outputTokens, usage.outputTokens),
			reasoningTokens: sum(
				decision.usage.reasoningTokens,
				usage.reasoningTokens,
			),
			cacheReadTokens: sum(
				decision.usage.cacheReadTokens,
				usage.cacheReadTokens,
			),
			cacheWriteTokens: sum(
				decision.usage.cacheWriteTokens,
				usage.cacheWriteTokens,
			),
			complete:
				model.attempts.length > 0 &&
				model.attempts.every(
					(attempt) =>
						attempt.usage?.inputTokens != null &&
						attempt.usage?.outputTokens != null,
				),
		};
		decision.answer = answer;
		decision.modelRef = model.modelRef;
	} finally {
		idle.clear();
	}
}
