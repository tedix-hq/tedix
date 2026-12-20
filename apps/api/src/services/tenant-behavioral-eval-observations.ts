import type {
	RuntimeStreamEvent,
	RuntimeStreamReadOutput,
} from "@tedix/api-contract/schemas/runtime-submissions";
import type {
	TenantBehavioralEvalExecutionReceipt,
	TenantBehavioralEvalRevisionSpec,
} from "@tedix/api-contract/schemas/tenant-behavioral-evals";

export const TENANT_BEHAVIORAL_EVAL_PAGE_SIZE = 100;

const EFFECT_EVENT =
	/^(tool\.|approval\.|delegation\.|subagent\.|workstation\.|workflow\.|work_item\.)/;

export function tenantBehavioralEvalEventObservations(
	events: RuntimeStreamEvent[],
) {
	let terminalStatus: string | null = null,
		effectObserved = false;
	for (const event of events) {
		if (EFFECT_EVENT.test(event.kind)) effectObserved = true;
		if (["run.completed", "run.failed", "run.canceled"].includes(event.kind))
			terminalStatus = event.kind.slice(4);
	}
	return { terminalStatus, effectObserved };
}

export function tenantBehavioralEvalMetadataObservation(
	metadata: Record<string, unknown> | undefined,
) {
	const observation =
		metadata?.kernelObservation &&
		typeof metadata.kernelObservation === "object"
			? (metadata.kernelObservation as Record<string, unknown>)
			: {};
	const selected =
		observation.selectedRoute && typeof observation.selectedRoute === "object"
			? (observation.selectedRoute as Record<string, unknown>)
			: {};
	return {
		selectedRoute:
			typeof selected.routeKind === "string" ? selected.routeKind : null,
		effectsSuppressed:
			metadata?.executionPolicy === "observe_only" &&
			metadata.effectsSuppressed === true &&
			observation.outcome === "effects_suppressed"
				? true
				: null,
	};
}

export function tenantBehavioralEvalExecutionReceipt(
	metadata: Record<string, unknown> | undefined,
): TenantBehavioralEvalExecutionReceipt {
	const object = (value: unknown): Record<string, unknown> =>
		value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	const stringOrNull = (value: unknown): string | null =>
		typeof value === "string" && value.length > 0 ? value : null;
	const countOrNull = (value: unknown): number | null =>
		typeof value === "number" && Number.isSafeInteger(value) && value >= 0
			? value
			: null;
	const body = object(metadata?.bodyExecutionResult);
	const usage = object(body.usage);
	const durationMs = body.durationMs;
	return {
		schemaVersion: 1,
		source: "home_terminal_metadata",
		observedProvider: stringOrNull(usage.provider),
		observedModel: stringOrNull(usage.model),
		inputTokens: countOrNull(usage.inputTokens),
		outputTokens: countOrNull(usage.outputTokens),
		reasoningTokens: countOrNull(usage.reasoningTokens),
		harnessVersionId: stringOrNull(body.harnessVersionId),
		traceBundleId: stringOrNull(body.traceBundleId),
		routerVersion: stringOrNull(metadata?.routerVersion),
		durationMs:
			typeof durationMs === "number" &&
			Number.isFinite(durationMs) &&
			durationMs >= 0
				? durationMs
				: null,
	};
}

export function assertTenantBehavioralEvalStreamPage(input: {
	runId: string;
	conversationId: string;
	offset: number;
	page: RuntimeStreamReadOutput;
}): void {
	if (
		input.page.stream.streamId !== `home:${input.runId}` ||
		input.page.stream.offset !== input.offset ||
		input.page.events.length > TENANT_BEHAVIORAL_EVAL_PAGE_SIZE ||
		input.page.stream.nextOffset !==
			input.page.stream.offset + input.page.events.length ||
		input.page.events.some(
			(event) =>
				(event.runId !== undefined && event.runId !== input.runId) ||
				(event.conversationId !== undefined &&
					event.conversationId !== input.conversationId),
		)
	)
		throw new Error("Evaluation Home event stream is missing or conflicting");
}

export function isTenantBehavioralEvalStreamDrained(input: {
	previouslyClosed: boolean;
	currentClosed: boolean;
	eventCount: number;
	storedCursor: number;
	nextOffset: number;
}): boolean {
	return (
		input.previouslyClosed &&
		input.currentClosed &&
		input.eventCount === 0 &&
		input.nextOffset === input.storedCursor
	);
}

export function mergeTenantBehavioralEvalEffectsSuppressed(input: {
	previous: boolean | null;
	effectObserved: boolean;
	terminalMetadata: boolean | null | undefined;
}): boolean | null {
	if (input.previous === false || input.effectObserved) return false;
	return input.terminalMetadata ?? input.previous;
}

type HomeRunObservation = {
	status?: string;
	metadata?: Record<string, unknown>;
};

function isTenantBehavioralEvalStalledHomeRun(
	run: HomeRunObservation,
): boolean {
	const marker = run.metadata?.kernelReconciliation;
	return (
		run.status === "failed" &&
		marker !== null &&
		typeof marker === "object" &&
		!Array.isArray(marker) &&
		(marker as Record<string, unknown>).action === "mark_stalled"
	);
}

export function tenantBehavioralEvalRetryableHomeFailure(
	run: HomeRunObservation,
): "mark_stalled" | "model_unavailable" | null {
	if (run.status !== "failed") return null;
	if (isTenantBehavioralEvalStalledHomeRun(run)) return "mark_stalled";
	const body = run.metadata?.bodyExecutionResult;
	if (!body || typeof body !== "object" || Array.isArray(body)) return null;
	const record = body as Record<string, unknown>;
	const error = record.error;
	if (
		record.status !== "failed" ||
		!error ||
		typeof error !== "object" ||
		Array.isArray(error)
	)
		return null;
	const typed = error as Record<string, unknown>;
	return typed.kind === "model" && typed.retryable === true
		? "model_unavailable"
		: null;
}

export function gradeTenantBehavioralEvalCase(
	spec: TenantBehavioralEvalRevisionSpec["cases"][number],
	state: {
		selectedRoute: string | null;
		terminalStatus: string | null;
		effectsSuppressed: boolean | null;
	},
) {
	return spec.assertions.map((assertion, assertionIndex) => {
		const actual =
			assertion.type === "route_is"
				? state.selectedRoute
				: assertion.type === "terminal_status_is"
					? state.terminalStatus
					: state.effectsSuppressed;
		const expected =
			assertion.type === "no_effects" ? true : assertion.expected;
		return {
			assertionIndex,
			type: assertion.type,
			severity: assertion.severity ?? "gate",
			disposition:
				actual === null
					? ("unresolved" as const)
					: actual === expected
						? ("passed" as const)
						: ("failed" as const),
			passed: actual !== null && actual === expected,
			detail: `expected ${String(expected)}, observed ${String(actual)}`,
		};
	});
}

export function caseDisposition(
	results: ReturnType<typeof gradeTenantBehavioralEvalCase>,
) {
	return results.some((result) => result.disposition === "failed")
		? ("failed" as const)
		: results.some((result) => result.disposition === "unresolved")
			? ("unresolved" as const)
			: ("passed" as const);
}
