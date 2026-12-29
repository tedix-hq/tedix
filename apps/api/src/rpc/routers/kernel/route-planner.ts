/** Bounded model-backed Home route planning. The selected model is authoritative;
 * availability failures get one configured fallback within the route deadline. Deterministic runtime
 * gates still own tool execution, delegation, approvals and cancellation. */

import { baseErrorConstructors } from "@tedix/api-contract/errors";
import { NoObjectGeneratedError } from "ai";
import { ZodError } from "zod";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { generatedOutput, tracedAi } from "../../../lib/traced-ai";
import { homeModelPrompt } from "./attachment-content";
import { billingPolicyDenialCode } from "./billing-reservation";
import { guardKernelRouteDecision } from "./delegation-intent";
import { kernelSpanContext } from "./gateway-attribution";
import type { SelectedKernelModel } from "./llm";
import {
	flatAbortSignal,
	KERNEL_LLM_FLAT_TIMEOUT_MS,
	KERNEL_STREAM_IDLE_TIMEOUT_MS,
} from "./llm-guard";
import {
	compareRouteDecision,
	type RouteDecisionObservation,
} from "./route-decision";
import { routeWriterContext } from "./route-decision-writer";
import {
	MAX_OUTPUT_TOKENS,
	ROUTE_PROVIDER_OPTIONS,
	routeOutput,
} from "./route-generation";
import { hedgedRouteStream } from "./route-hedging";
import type {
	KernelRouteAttempt,
	PlanKernelRouteArgs,
	PlanKernelRouteResult,
} from "./route-planner-types";
import {
	answerInstruction,
	buildRouteModelPrompt,
	buildUserPrompt,
	isLocalRouteModel,
	routeOutputShape,
	routeSampling,
	routeSystemPrompt,
	routeVersionPrompt,
} from "./route-prompt";
import { EmptyRouteStreamError } from "./route-stream-errors";
import { streamHomeAnswer } from "./route-streams";
import {
	azureTraceInput,
	resolveRouteHedgeAfterMs,
	shapeRouteUsage,
} from "./route-usage";
import { getRouterVersion } from "./router-version";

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
				const ownProvider = args.abortSignal?.aborted
					? null
					: (model?.ownProviderError?.(error) ?? null);
				if (
					ownProvider?.failure === "key_rejected" ||
					ownProvider?.failure === "model_missing"
				)
					throw ownProvider;
				if (
					!model ||
					args.abortSignal?.aborted ||
					(!routeRetryable(error) && !ownProvider) ||
					(args.env?.TEDIX_LOCAL_DEMO_ENABLED === "true" &&
						!NoObjectGeneratedError.isInstance(error))
				)
					throw error;
				retried = true;
				const remainingMs = () =>
					(args.generationTimeoutMs ?? KERNEL_LLM_FLAT_TIMEOUT_MS) -
					(Date.now() - startedAt);
				const fallbackModel = model.retryModel
					? await model.retryModel(
							ownProvider?.failure === "balance_exhausted"
								? "credits_exhausted"
								: undefined,
						)
					: null;
				// Nothing else may answer: say which key failed.
				if (ownProvider && !fallbackModel) throw ownProvider;
				// An invalid decision still warrants one structured re-ask when
				// no other provider is eligible. An outage does not.
				const retryModel =
					fallbackModel ??
					(!model.retryModel || NoObjectGeneratedError.isInstance(error)
						? model.forOperation()
						: null);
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
						routeVersionPrompt(args.routeChoice),
					),
					usage: shapeRouteUsage(undefined, model),
					traceInput: azureTraceInput(
						model,
						homeModelPrompt(
							buildUserPrompt(
								args.content,
								args.context,
								answerInstruction(model),
							),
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
			(autoRouter ||
				retried ||
				args.routeChoice ||
				isLocalRouteModel(routeModel)) &&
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
		const modelPrompt = buildRouteModelPrompt(args, retry);
		const requestTrace = azureTraceInput(model, modelPrompt);
		const output = routeOutput(args.routeChoice, isLocalRouteModel(model));
		const result = await tracedAi.generateText({
			model: model.model,
			output,
			instructions: routeSystemPrompt(model),
			runtimeContext: span,
			telemetry: { functionId: "kernel.route_plan" },
			...modelPrompt,
			maxOutputTokens: MAX_OUTPUT_TOKENS,
			providerOptions: ROUTE_PROVIDER_OPTIONS,
			...routeSampling(model),
			// Flat abort: a stalled request never settles and never throws;
			// the timeout rejects while preserving the selected route.
			// Combined with the operator abort signal so a mid-turn cancel actually
			// stops this call instead of running to completion unattended.
			abortSignal: flatAbortSignal(generationTimeoutMs, abortSignal),
			// The planner owns the single fallback and shared deadline.
			maxRetries: 0,
			// GPT-5 reasoning models do not support temperature (ignored
			// with a warning), so only local models get one.
		});
		return {
			...(await generatedOutput(result, output)),
			routerVersion: await getRouterVersion(
				routeVersionPrompt(args.routeChoice),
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
