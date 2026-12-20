import {
	parseJevSettings,
	type JevSettings,
} from "@tedix/api-contract/schemas/jev";
import type { DbClient } from "@tedix/db/client";
import { getOrganizationById } from "@tedix/db/queries/organizations/records";
import type { JevAnswer } from "@tedix/workers-ai/jev";
import { executeJevJudgment } from "../../../services/jev-judgment";
import type { KernelContext } from "./context-types";
import type { KernelContextCache } from "../../../kernel/context-cache";
import type {
	KernelGatewayContext,
	KernelExecutionAttempt,
} from "./gateway-attribution";
import type { KernelEnv } from "./llm";
import {
	routeDecisionQuestions,
	routeDecisionState,
	type RouteDecisionAttachment,
} from "./route-decision-input";
import { HOME_ROUTE_KINDS, type KernelRouteDecision } from "./route-schema";

export {
	routeDecisionAttachments,
	routeDecisionQuestions,
	routeDecisionState,
	type RouteDecisionAttachment,
} from "./route-decision-input";

export type HomeRoutePolicy = JevSettings["purposes"]["homeRoute"];
const ROUTE_ADMISSION_TIMEOUT_MS = 10_000;
export interface RouteChoice {
	routeKind: KernelRouteDecision["routeKind"];
	targetTediId: string | null;
	targetTediLabel: string | null;
	confidence: number;
}
export interface RouteDecisionObservation {
	version: 1;
	mode: HomeRoutePolicy["mode"];
	model: HomeRoutePolicy["model"];
	threshold: number;
	shadowTurns: number;
	latencyMs: number;
	admissionLatencyMs?: number;
	inferenceLatencyMs?: number;
	timeoutPhase?: "admission" | "inference";
	routerLatencyMs?: number;
	targetOptions?: Record<string, string>;
	status: "selected" | "uncertain" | "unavailable" | "timeout" | "ineligible";
	choice: RouteChoice | null;
	probabilities: Record<string, number>;
	targetProbabilities: Record<string, number>;
	executionIds: string[];
	applied: boolean;
	routeAgreement: boolean | null;
	targetAgreement: boolean | null;
	writerFailed?: boolean;
}

/** Require a complete distribution over exactly the live options; never trust confidence alone. */
export function choiceProbability(
	answer: JevAnswer | undefined,
	options: string[],
): number | null {
	if (answer?.type !== "choice" || !options.includes(answer.choice))
		return null;
	const ps = answer.probabilities;
	if (
		Object.keys(ps).length !== options.length ||
		options.some(
			(key) => !Number.isFinite(ps[key]) || ps[key]! < 0 || ps[key]! > 1,
		)
	)
		return null;
	const sum = options.reduce((total, key) => total + ps[key]!, 0);
	const chosen = ps[answer.choice]!;
	if (Math.abs(sum - 1) > 0.02 || options.some((key) => ps[key]! > chosen))
		return null;
	if (
		!Number.isFinite(answer.confidence) ||
		answer.confidence < 0 ||
		answer.confidence > 1
	)
		return null;
	return Math.min(chosen, answer.confidence);
}

export function resolveRouteChoice(
	answers: Record<string, JevAnswer>,
	context: KernelContext,
): RouteChoice | null {
	const confidence = choiceProbability(answers.route, [...HOME_ROUTE_KINDS]);
	if (confidence === null || answers.route?.type !== "choice") return null;
	const routeKind = answers.route.choice as RouteChoice["routeKind"];
	if (routeKind !== "delegate_tedi" && routeKind !== "suggest_handoff")
		return { routeKind, targetTediId: null, targetTediLabel: null, confidence };
	if (context.delegationAvailable === false) return null;
	const targetConfidence = choiceProbability(answers.target, [
		"NONE",
		...context.tedis.map((_, i) => `t${i}`),
	]);
	if (targetConfidence === null || answers.target?.type !== "choice")
		return null;
	const target = context.tedis.find(
		(_, i) =>
			answers.target!.type === "choice" && answers.target!.choice === `t${i}`,
	);
	return target
		? {
				routeKind,
				targetTediId: target.id,
				targetTediLabel: target.name,
				confidence: Math.min(confidence, targetConfidence),
			}
		: null;
}

export async function readHomeRoutePolicy(
	db: DbClient,
	organizationId: string,
	cache?: KernelContextCache,
): Promise<HomeRoutePolicy | null> {
	try {
		const read = () => getOrganizationById(db, organizationId);
		const org = await (cache
			? cache.read(organizationId, "organization", read)
			: read());
		const settings = org ? parseJevSettings(org.metadata) : null;
		return settings?.enabled ? settings.purposes.homeRoute : null;
	} catch {
		return null;
	}
}

export async function decideHomeRoute(input: {
	db: DbClient;
	env: KernelEnv;
	gatewayContext: KernelGatewayContext;
	content: string;
	context: KernelContext;
	policy: HomeRoutePolicy;
	signal?: AbortSignal;
	ineligible?: boolean;
	/** Files attached to the request, named so the text-only judge knows they exist. */
	attachments?: readonly RouteDecisionAttachment[];
	hold?: (work: Promise<void>) => void;
	onExecutionAttempts?: (attempts: readonly KernelExecutionAttempt[]) => void;
}): Promise<RouteDecisionObservation> {
	const { policy, context } = input;
	const started = Date.now();
	const observation: RouteDecisionObservation = {
		version: 1,
		mode: policy.mode,
		model: policy.model,
		threshold: policy.minConfidence,
		shadowTurns: policy.shadowTurns,
		latencyMs: 0,
		status: "unavailable",
		choice: null,
		probabilities: {},
		targetProbabilities: {},
		targetOptions: Object.fromEntries(
			context.tedis.map((tedi, i) => [`t${i}`, tedi.id]),
		),
		executionIds: [],
		applied: false,
		routeAgreement: null,
		targetAgreement: null,
	};
	// Clef sees text, not images: an attached image reaches it as a manifest
	// entry, and the judge is told to lower confidence when the route depends on
	// content the text does not describe.
	if (input.ineligible || !input.env.AI || input.signal?.aborted)
		return { ...observation, status: "ineligible" };
	const controller = new AbortController();
	const signal = AbortSignal.any([
		controller.signal,
		...(input.signal ? [input.signal] : []),
	]);
	let admittedAt: number | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let resolveTimeout: (value: RouteDecisionObservation) => void;
	const timeout = new Promise<RouteDecisionObservation>((resolve) => {
		resolveTimeout = resolve;
	});
	const armTimeout = (ms: number, phase: "admission" | "inference") => {
		clearTimeout(timer);
		if (!input.hold) return;
		timer = setTimeout(() => {
			observation.status = "timeout";
			observation.timeoutPhase = phase;
			controller.abort();
			resolveTimeout(observation);
		}, ms);
	};
	// The provider's budget starts after governed admission, as in callJev.
	// Admission remains awaited and separately bounded; it is never bypassed.
	armTimeout(ROUTE_ADMISSION_TIMEOUT_MS, "admission");
	const questions = routeDecisionQuestions(context);
	const work = executeJevJudgment({
		db: input.db,
		env: input.env,
		context: input.gatewayContext,
		model: policy.model,
		transport: "cloudflare",
		source: "kernel:route-decision",
		billingSource: "kernel",
		sessionType: "kernel",
		state: routeDecisionState(
			input.content,
			context,
			questions,
			input.attachments,
		),
		questions,
		timeoutMs: policy.timeoutMs,
		holdUsagePersistence: input.hold,
		signal,
		onExecutionAttempts: (attempts) => {
			observation.executionIds.push(...attempts.map((a) => a.executionId));
			input.onExecutionAttempts?.(attempts);
			if (signal.aborted) return;
			admittedAt = Date.now();
			observation.admissionLatencyMs = admittedAt - started;
			armTimeout(policy.timeoutMs, "inference");
		},
	})
		.then((result) => {
			if (!result) return observation;
			const choice = resolveRouteChoice(result.answers, context);
			return {
				...observation,
				choice,
				status:
					choice && choice.confidence >= policy.minConfidence
						? ("selected" as const)
						: ("uncertain" as const),
				probabilities:
					result.answers.route?.type === "choice"
						? result.answers.route.probabilities
						: {},
				targetProbabilities:
					result.answers.target?.type === "choice"
						? result.answers.target.probabilities
						: {},
			};
		})
		.catch(() => observation);
	try {
		// Keep admitted usage persistence alive even if the hot path stops waiting.
		input.hold?.(work.then(() => undefined));
		const result = input.hold
			? await Promise.race([work, timeout])
			: await work;
		const ended = Date.now();
		return {
			...result,
			executionIds: [...result.executionIds],
			latencyMs: ended - started,
			...(admittedAt === undefined
				? {}
				: { inferenceLatencyMs: ended - admittedAt }),
		};
	} finally {
		clearTimeout(timer);
	}
}

export function compareRouteDecision(
	observation: RouteDecisionObservation,
	route: KernelRouteDecision | null,
): RouteDecisionObservation {
	const choice = observation.choice;
	return {
		...observation,
		routeAgreement:
			choice && route ? choice.routeKind === route.routeKind : null,
		targetAgreement:
			choice?.targetTediId && route
				? choice.targetTediId === route.targetTediId
				: null,
	};
}
