/** Bounded model-backed Home route planning. The selected model is authoritative;
 * availability failures get one configured fallback within the route deadline. Deterministic runtime
 * gates still own tool execution, delegation, approvals and cancellation. */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { NoObjectGeneratedError } from "ai";
import { ZodError } from "zod";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { objectSpanTelemetry, tracedAi } from "../../../lib/traced-ai";
import { type HomeAttachmentPart, homeModelPrompt } from "./attachment-content";
import { billingPolicyDenialCode } from "./billing-reservation";
import type { KernelContext } from "./context-assembly";
import { guardKernelRouteDecision } from "./delegation-intent";
import {
	type KernelExecutionAttempt,
	type KernelGatewayContext,
	kernelSpanContext,
} from "./gateway-attribution";
import type { KernelEnv, SelectedKernelModel } from "./llm";
import {
	flatAbortSignal,
	KERNEL_LLM_FLAT_TIMEOUT_MS,
	KERNEL_STREAM_IDLE_TIMEOUT_MS,
} from "./llm-guard";
import {
	compareRouteDecision,
	type RouteChoice,
	type RouteDecisionObservation,
} from "./route-decision";
import {
	routeDetailsSchema,
	routeDetailsInstruction,
	routeWriterContext,
	ROUTE_DETAILS_PROMPT_VERSION,
} from "./route-decision-writer";
import {
	kernelRouteGenerationSchema,
	MAX_OUTPUT_TOKENS,
	repairRouteDecisionText,
	ROUTE_PROVIDER_OPTIONS,
} from "./route-generation";
import { hedgedRouteStream } from "./route-hedging";
import {
	ANSWER_INSTRUCTION,
	buildUserPrompt,
	ROUTE_INSTRUCTION,
	ROUTE_RETRY_INSTRUCTION,
	routeOutputShape,
	SYSTEM_PROMPT,
} from "./route-prompt";
import type { KernelRouteDecision } from "./route-schema";
import {
	EmptyRouteStreamError,
	streamHomeAnswer,
	streamRoutePlan,
} from "./route-streams";
import {
	azureTraceInput,
	type KernelRouteTraceInput,
	type KernelRouteUsage,
	resolveRouteHedgeAfterMs,
	shapeRouteUsage,
} from "./route-usage";
import { getRouterVersion } from "./router-version";

export interface KernelRouteAttempt {
	model: string;
	outcome: "succeeded" | "invalid" | "timeout" | "unavailable" | "denied";
	ms: number;
}

function routeRetryable(error: unknown): boolean {
	if (billingPolicyDenialCode(error)) return false;
	if (NoObjectGeneratedError.isInstance(error)) return true;
	if (!error || typeof error !== "object") return false;
	const e = error as {
		name?: string;
		message?: string;
		statusCode?: number;
		status?: number;
		cause?: unknown;
	};
	const status = e.statusCode ?? e.status;
	return (
		status === 429 ||
		(typeof status === "number" && status >= 500 && status < 600) ||
		e.name === "TimeoutError" ||
		/timeout|timed out|stalled/i.test(e.message ?? "") ||
		(Boolean(e.cause) && routeRetryable(e.cause))
	);
}

/**
 * A route decision stamped with the router's content-hash version — harness
 * evidence v1 (the router itself is a harness component and needs
 * versioning/evals; see docs/engineering/cognition/runtime.md).
 *
 * `routerVersion` is server-stamped after parsing, never model-generated. The stamped
 * object is assignable to `KernelRouteDecision`, so it flows verbatim into run
 * metadata (`kernelRoute`, turn-work.ts) with zero consumer changes — route
 * records become groupable by router version for evals.
 */
export type StampedKernelRouteDecision = KernelRouteDecision & {
	routerVersion: string;
};

/**
 * Route planner result: the stamped decision with the LLM call's token usage
 * attached as one extra `usage` key. The decision fields stay top-level so the
 * result is still assignable to `KernelRouteDecision` and flows verbatim into
 * run metadata as `kernelRoute` (`usage` is a harmless extra key on the JSON
 * bag, not part of the model-facing route contract). Token usage is execution
 * evidence the turn body threads into the kernel `bodyExecutionResult`.
 */
export type PlanKernelRouteResult = StampedKernelRouteDecision & {
	modelRef?: string;
	usage: KernelRouteUsage;
	/** Provider request captured at the call site, retained only for the redacted trace writer. */
	traceInput: KernelRouteTraceInput;
	/**
	 * Single-hedge record of the streaming route pass (null on the buffered
	 * `generateObject` path). Stamped into run metadata as `kernelRouteHedge`.
	 */
	hedge: KernelRouteHedge | null;
	recovery?: "invalid_route_decision" | "invalid_route_details";
};

/**
 * What the route-pass hedge did on this turn. Present on every streamed pass
 * so the fire rate and the extra tokens can be read from run metadata and
 * Workers Logs (`[kernel.route.hedge]` is logged once per fired hedge).
 *
 * `primaryFirstPartialMs` / `hedgeFirstPartialMs` are each measured from that
 * request's own dispatch; null when the request never produced a partial.
 */
export interface KernelRouteHedge {
	fired: boolean;
	/** The configured deadline; 0 means the hedge is disabled. */
	afterMs: number;
	winner: "primary" | "hedge";
	/** Tokens the provider reported for the aborted request, if any. */
	loserTokens: { input: number | null; output: number | null } | null;
	/** Admission id of the aborted request (its reservation stays unsettled, as for any aborted call). */
	loserExecutionId: string | null;
	primaryFirstPartialMs: number | null;
	hedgeFirstPartialMs: number | null;
}

/**
 * Arguments for {@link planKernelRoute}.
 *
 * With `onAnswerDelta`, every model uses a single `streamObject` pass:
 * answer-field deltas are emitted incrementally as the model produces them
 * (held back until routeKind is known), and the final validated decision is
 * obtained via `await result.object`. Malformed decisions get one same-schema
 * re-ask (streamed for Auto), then a tool-free answer_in_home fallback.
 * Provider failures, admission denials and cancellation retain their cause.
 * Every inference attempt remains metered.
 *
 * @returns a stamped decision and usage, or null when unavailable/canceled.
 */
export type PlanKernelRouteArgs = {
	images?: (string | HomeAttachmentPart)[];
	content: string;
	context: KernelContext;
	decisionMode?: "shadow" | "enforce";
	decisionModel?: () => Promise<RouteDecisionObservation>;
	/** Server-selected choice; never sourced from writer output. */
	routeChoice?: RouteChoice;
	onExecutionAttempts?: (attempts: readonly KernelExecutionAttempt[]) => void;
	onRouteAttempts?: (attempts: readonly KernelRouteAttempt[]) => void;
	model: SelectedKernelModel | null;
	/** Worker configuration for caller attribution. */
	env?: KernelEnv | null;
	/**
	 * Token-delta sink for the single `streamObject` pass, on fixed models and
	 * the Auto Router alike. The Auto Router streams a tool-free answer only
	 * when the route pass produced none.
	 * Fail-soft: a sink error never breaks the provider stream.
	 */
	onAnswerDelta?: (delta: string) => void;
	/**
	 * Provisional-rationale sink for the single-pass streaming path. Action
	 * routes stream `details.rationale`, including when `answer` stays null
	 * (delegate_tedi, propose_tool_write, run_workflow, ask_human). Forwarding
	 * them is what replaces the blank screen with the decision forming.
	 *
	 * Display only. It carries no authority: it never becomes the durable
	 * answer, never reaches the ledger, accounting, approvals or cost
	 * attribution, and is superseded by the settled route (and dropped on an
	 * abort). Fail-soft: a sink error never breaks the stream.
	 */
	onRationaleDelta?: (delta: string) => void;
	/**
	 * Idle bound (ms) for the `streamObject` pass — reset on every chunk. Defaults
	 * to the generous production constant; tests inject a tiny value.
	 */
	streamIdleMs?: number;
	/**
	 * Flat bound (ms) for the `generateObject` pass. Defaults to the
	 * generous production constant; tests inject a tiny value.
	 */
	generationTimeoutMs?: number;
	/** Threaded into `cf-aig-metadata` so kernel gateway rows are
	 * org-attributable in the cost ledger. */
	organizationId?: string;
	/** Full immutable correlation for the selected routing model. */
	gatewayContext?: KernelGatewayContext;
	/**
	 * Optional per-turn operator-abort signal (`KernelDO.cancelTurn` —
	 * docs/engineering/cognition/kernel-execution-model.md "Operator cancel"). Combined
	 * (`AbortSignal.any`) with every internal timeout/idle signal on every
	 * provider path, so an operator cancel actually stops the in-flight LLM
	 * call instead of just being ignored until it finishes.
	 *
	 * Classification: an abort caused by this signal is never treated as a
	 * provider failure and never starts a second dispatch. The function still returns `null` (the
	 * existing "no route" contract): the caller's run row is already
	 * `canceled` by the time this rejects (`cancelKernelRunCore` durably marks
	 * canceled before calling `cancelTurn`), so the turn body's pre-materialize
	 * cancel gate settles it as a clean cancel regardless of this return value.
	 */
	abortSignal?: AbortSignal;
	readSteering?: () => Promise<string[]>;
};

/**
 * Plan the Home route, then apply the post-verdict guard
 * (`delegation-intent.ts`): clears a Home answer that promises a delegation
 * no route dispatches. Applied to streamed and nonstreamed decisions from the selected model. `null` (no route) passes through untouched.
 */
export async function planKernelRoute(
	args: PlanKernelRouteArgs,
): Promise<PlanKernelRouteResult | null> {
	if (!args.decisionModel || args.abortSignal?.aborted)
		return planKernelRouteWithRecovery(args);
	const judgment = args.decisionModel();
	let observation: RouteDecisionObservation | undefined;
	let route: PlanKernelRouteResult | null = null;
	let routerStarted = Date.now();
	try {
		if (args.decisionMode === "enforce") observation = await judgment;
		const choice =
			observation?.status === "selected" ? observation.choice : null;
		routerStarted = Date.now();
		route = await planKernelRouteWithRecovery(
			choice
				? {
						...args,
						routeChoice: choice,
						context: routeWriterContext(args.context, choice),
					}
				: args,
		);
		return route;
	} finally {
		observation ??= await judgment;
		const compared = {
			...compareRouteDecision(observation, route),
			routerLatencyMs: Date.now() - routerStarted,
			...(route?.recovery === "invalid_route_details"
				? { writerFailed: true }
				: {}),
		};
		compared.applied =
			args.decisionMode === "enforce" && observation.status === "selected";
		if (route) route.routeDecision = compared;
		console.info({
			component: "kernel.route_decision",
			runId: args.gatewayContext?.runId ?? null,
			organizationId: args.organizationId ?? null,
			...compared,
		});
	}
}

async function planKernelRouteWithRecovery(
	input: PlanKernelRouteArgs,
): Promise<PlanKernelRouteResult | null> {
	const args: PlanKernelRouteArgs = input;
	const model =
		args.model?.forRouteOperation?.() ?? args.model?.forOperation() ?? null;
	const attempts = model?.attempts ?? [];
	const autoRouter = Boolean(
		model &&
		typeof model.model !== "string" &&
		model.model.modelId === "cloudflare/auto",
	);
	// Recovered answers are delivered only after the route guard.
	let streamedAnswer = false;
	const onAnswerDelta = !args.onAnswerDelta
		? undefined
		: (delta: string) => {
				streamedAnswer = true;
				args.onAnswerDelta?.(delta);
			};
	const startedAt = Date.now();
	const deadlineMs = args.generationTimeoutMs ?? KERNEL_LLM_FLAT_TIMEOUT_MS;
	const routeAttempts: KernelRouteAttempt[] = [];
	const record = (
		selected: SelectedKernelModel,
		start: number,
		error?: unknown,
	) => {
		routeAttempts.push({
			model:
				typeof selected.model === "string"
					? selected.model
					: selected.model.modelId,
			outcome: !error
				? "succeeded"
				: billingPolicyDenialCode(error)
					? "denied"
					: NoObjectGeneratedError.isInstance(error)
						? "invalid"
						: /timeout|timed out|stalled/i.test(String(error))
							? "timeout"
							: "unavailable",
			ms: Math.max(0, Date.now() - start),
		});
	};
	let retried = false;
	let routeModel = model;
	try {
		const planned = await planKernelRouteUnguarded({
			...args,
			onAnswerDelta,
			env: { ...args.env, KERNEL_ROUTE_HEDGE_AFTER_MS: "0" },
			generationTimeoutMs: Math.max(1, Math.floor(deadlineMs / 2)),
			abortSignal: flatAbortSignal(
				Math.max(1, Math.floor(deadlineMs / 2)),
				args.abortSignal,
			),
			onRationaleDelta: args.onRationaleDelta,
			model,
			gatewayContext: {
				...args.gatewayContext,
				organizationId:
					args.gatewayContext?.organizationId ?? args.organizationId,
				executionAttempts: attempts,
			},
		})
			.then((result) => {
				if (!result && !args.abortSignal?.aborted && model)
					throw new DOMException("Route attempt timed out", "TimeoutError");
				if (model && result) record(model, startedAt);
				return result;
			})
			.catch(async (error) => {
				if (model) record(model, startedAt, error);
				if (
					!model ||
					args.abortSignal?.aborted ||
					!routeRetryable(error) ||
					(args.env?.TEDIX_LOCAL_DEMO_ENABLED === "true" &&
						!NoObjectGeneratedError.isInstance(error))
				)
					throw error;
				retried = true;
				const remainingMs = () =>
					(args.generationTimeoutMs ?? KERNEL_LLM_FLAT_TIMEOUT_MS) -
					(Date.now() - startedAt);
				const retryModel = model.retryModel
					? await model.retryModel()
					: model.forOperation();
				// Reasoning models can take longer than 10s to produce a valid route.
				// Spend the remaining deadline on the re-ask, reserving a quarter
				// for the tool-free answer rather than clipping every retry at 10s.
				const timeoutMs = Math.max(0, Math.floor(remainingMs() * 0.75));
				// Record field paths and error codes, never provider text or input values.
				let validationCause: unknown = error.cause;
				for (
					let depth = 0;
					depth < 5 &&
					validationCause instanceof Error &&
					!(validationCause instanceof ZodError);
					depth++
				) {
					validationCause = validationCause.cause;
				}
				const validationIssues =
					validationCause instanceof ZodError
						? validationCause.issues.slice(0, 12).map((issue) => ({
								code: issue.code,
								path: issue.path.map(String).join(".").slice(0, 160),
							}))
						: [];
				const retryLog = {
					component: "kernel.route_planner",
					finishReason: NoObjectGeneratedError.isInstance(error)
						? error.finishReason
						: null,
					outputCharacters: NoObjectGeneratedError.isInstance(error)
						? (error.text?.length ?? null)
						: null,
					outputShape: routeOutputShape(
						NoObjectGeneratedError.isInstance(error) ? error.text : undefined,
					),
					validationIssues,
					event: "route_decision_retry",
					error: safeExceptionTopology(error),
					model:
						typeof model.model === "string" ? model.model : model.model.modelId,
					runId: args.gatewayContext?.runId ?? null,
					timeoutMs,
				};
				let recovered: PlanKernelRouteResult | null = null;
				if (timeoutMs > 0 && retryModel) {
					routeModel = retryModel;
					const retryStarted = Date.now();
					console.warn({ ...retryLog, outcome: "started" });
					try {
						recovered = await planKernelRouteUnguarded(
							{
								...args,
								model: retryModel,
								// Auto's buffered json_schema path can outlast the recovery
								// deadline; retain the streamed forced-tool transport.
								onAnswerDelta: autoRouter ? () => {} : undefined,
								onRationaleDelta: undefined,
								generationTimeoutMs: timeoutMs,
								abortSignal: flatAbortSignal(timeoutMs, args.abortSignal),
							},
							true,
						);
						record(
							retryModel,
							retryStarted,
							recovered
								? undefined
								: new DOMException("Route timed out", "TimeoutError"),
						);
					} catch (retryError) {
						record(retryModel, retryStarted, retryError);
						if (!routeRetryable(retryError)) throw retryError;
					} finally {
						console.warn({
							...retryLog,
							outcome: recovered ? "succeeded" : "failed",
						});
						attempts.push(...retryModel.attempts);
					}
				}
				if (recovered) return recovered;
				if (!NoObjectGeneratedError.isInstance(error)) return null;
				if (args.abortSignal?.aborted || remainingMs() <= 0) return null;
				console.warn({
					...retryLog,
					event: "route_decision_fallback",
					routeKind: "answer_in_home",
					reason: "invalid_route_decision",
				});
				const fallback: PlanKernelRouteResult = {
					routeKind: "answer_in_home",
					answer: null,
					rationale:
						"Invalid route decision after bounded retry; tool-free answer only.",
					risk: "low",
					confidence: 0,
					effortClass: "single_read",
					targetTediId: null,
					targetTediLabel: null,
					targetActivityId: null,
					plannedToolIds: [],
					toolIntent: null,
					workflowHint: null,
					clarifyingQuestion: null,
					evidenceExpectation: null,
					routerVersion: await getRouterVersion(
						args.routeChoice
							? `${SYSTEM_PROMPT}\n${ROUTE_DETAILS_PROMPT_VERSION}`
							: SYSTEM_PROMPT,
					),
					usage: shapeRouteUsage(undefined, model),
					traceInput: azureTraceInput(
						model,
						homeModelPrompt(
							buildUserPrompt(args.content, args.context, ANSWER_INSTRUCTION),
							args.images,
							args.context.history,
						),
					),
					hedge: null,
					recovery: "invalid_route_decision",
				};
				const answerModel = (routeModel ?? model).forOperation();
				try {
					if (
						!args.routeChoice ||
						args.routeChoice.routeKind === "answer_in_home"
					)
						await streamHomeAnswer(
							{
								...args,
								// The final message includes the notice once, after the answer settles.
								onAnswerDelta: undefined,
								abortSignal: flatAbortSignal(
									Math.max(1, Math.min(20_000, remainingMs())),
									args.abortSignal,
								),
							},
							answerModel,
							fallback,
						);
				} finally {
					attempts.push(...answerModel.attempts);
				}
				if (args.routeChoice) {
					fallback.confidence = args.routeChoice.confidence;
					fallback.recovery = "invalid_route_details";
					if (args.routeChoice.routeKind !== "answer_in_home") {
						fallback.routeKind = "ask_human";
						fallback.answer = null;
						fallback.clarifyingQuestion =
							"I found where this belongs, but couldn't prepare the request. Please try again.";
						fallback.rationale =
							"The selected route needs valid details before it can run.";
					}
				} else {
					fallback.answer = `Routing had trouble; answering directly.\n\n${fallback.answer}`;
				}
				return fallback;
			});
		if (!planned) return null;
		planned.usage.attempts = attempts;
		planned.usage.attemptCount = attempts.length;
		const guarded = guardKernelRouteDecision(planned);
		if (
			(autoRouter || retried || args.routeChoice) &&
			guarded.routeKind === "answer_in_home" &&
			routeModel
		) {
			// One pass: the route pass already wrote the final answer, streamed as
			// it grew. A second, tool-free pass is needed only when the guard
			// downgraded another route (its answer, if any, was a preview of that
			// route, and nothing was streamed) or the model left the answer empty.
			const routeAnswer =
				planned.routeKind === "answer_in_home" ? guarded.answer?.trim() : "";
			if (routeAnswer) {
				if (!streamedAnswer) {
					// The buffered fallback pass produced the answer in one piece.
					guarded.answer = routeAnswer;
					try {
						onAnswerDelta?.(routeAnswer);
					} catch {
						/* Advisory delivery only. */
					}
				}
			} else {
				const answerModel = routeModel.forOperation();
				try {
					await streamHomeAnswer(args, answerModel, guarded);
				} finally {
					attempts.push(...answerModel.attempts);
				}
			}
		}
		guarded.modelRef ??= routeModel?.modelRef;
		return guarded;
	} catch (error) {
		if (args.abortSignal?.aborted) return null;
		throw error;
	} finally {
		args.onExecutionAttempts?.(attempts);
		args.onRouteAttempts?.(routeAttempts);
	}
}

async function planKernelRouteUnguarded(
	args: PlanKernelRouteArgs,
	retry = false,
): Promise<PlanKernelRouteResult | null> {
	const {
		content,
		context,
		model,
		onAnswerDelta,
		onRationaleDelta,
		streamIdleMs = KERNEL_STREAM_IDLE_TIMEOUT_MS,
		organizationId,
		gatewayContext,
		generationTimeoutMs = KERNEL_LLM_FLAT_TIMEOUT_MS,
		abortSignal,
	} = args;
	// One span identity for the selected generation path, derived from the same
	// correlation the AI Gateway metadata carries, so a trace and a cost row
	// name the same run.
	const span = kernelSpanContext({
		...gatewayContext,
		organizationId: gatewayContext?.organizationId ?? organizationId,
		source: gatewayContext?.source ?? "route_plan",
	});
	// Already aborted before this pass even started (the operator canceled while
	// this turn was queued/context-assembling) — nothing to classify as a
	// provider failure; just don't start a doomed LLM call.
	if (abortSignal?.aborted) {
		console.warn({
			component: "kernel.route_planner",
			event: "operator_aborted_before_start",
		});
		return null;
	}
	if (!model) return null;

	if (onAnswerDelta) {
		const hedged = hedgedRouteStream({
			streamRoutePlan,
			images: args.images,
			content,
			context,
			model,
			onAnswerDelta,
			onRationaleDelta,
			retry,
			streamIdleMs,
			abortSignal,
			span,
			routeChoice: args.routeChoice,
			hedgeAfterMs:
				retry || args.routeChoice ? 0 : resolveRouteHedgeAfterMs(args.env),
			organizationId: gatewayContext?.organizationId ?? organizationId,
		});
		try {
			return await hedged.run();
		} catch (error) {
			if (abortSignal?.aborted) return null;
			if (hedged.idleTimedOut())
				throw baseErrorConstructors.SERVICE_UNAVAILABLE({
					message: "[kernel] route stream idle timeout",
					cause: error,
				});
			if (error instanceof EmptyRouteStreamError) throw error.cause;
			throw error;
		}
	}

	try {
		const modelPrompt = homeModelPrompt(
			buildUserPrompt(
				content,
				context,
				args.routeChoice
					? routeDetailsInstruction(args.routeChoice)
					: retry
						? ROUTE_RETRY_INSTRUCTION
						: ROUTE_INSTRUCTION,
			),
			args.images,
			context.history,
		);
		const requestTrace = azureTraceInput(model, modelPrompt);
		const result = await tracedAi.generateObject({
			model: model.model,
			schema: args.routeChoice
				? routeDetailsSchema(args.routeChoice)
				: kernelRouteGenerationSchema,
			repairText: repairRouteDecisionText,
			instructions: SYSTEM_PROMPT,
			telemetry: objectSpanTelemetry("kernel.route_plan", span),
			...modelPrompt,
			maxOutputTokens: MAX_OUTPUT_TOKENS,
			providerOptions: ROUTE_PROVIDER_OPTIONS,
			// Flat abort: a stalled generateObject never settles and never throws;
			// the timeout rejects while preserving the selected route.
			// Combined with the operator abort signal so a mid-turn cancel actually
			// stops this call instead of running to completion unattended.
			abortSignal: flatAbortSignal(generationTimeoutMs, abortSignal),
			// The planner owns the single fallback and shared deadline.
			maxRetries: 0,
			// GPT-5 reasoning models do not support temperature (ignored
			// with a warning), so we omit it.
		});
		return {
			...result.object,
			routerVersion: await getRouterVersion(
				args.routeChoice
					? `${SYSTEM_PROMPT}\n${ROUTE_DETAILS_PROMPT_VERSION}`
					: SYSTEM_PROMPT,
			),
			usage: shapeRouteUsage(result.usage, model),
			traceInput: requestTrace,
			hedge: null,
		};
	} catch (error) {
		if (abortSignal?.aborted) {
			// Operator cancellation resolves as cancellation, without another dispatch.
			console.warn({
				component: "kernel.route_planner",
				event: "operator_aborted_generation",
			});
			return null;
		}
		if (billingPolicyDenialCode(error)) {
			// Billing admission denials retain their cause for the caller's notice.
			throw error;
		}
		// Provider failures retain the selected route. Context recovery belongs to
		// the caller; admission and cancellation failures keep their original cause.
		throw error;
	}
}
