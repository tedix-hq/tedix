type Phase =
	| "auth"
	| "policy"
	| "catalogResolution"
	| "handler"
	| "persistence";

/** A tools/call slower than this logs the steps that spent the time. */
export const SLOW_TOOL_CALL_MS = 3000;
/** Longest one gateway policy or approval lookup may hold a call before it fails closed. */
export const GATEWAY_STEP_DEADLINE_MS = 3000;
const MAX_STEPS = 24;
const REPORTED_STEPS = 8;

/** Server-owned request state; never read timing values from caller headers. */
const requests = new WeakMap<object, PhaseTimings>();

/** Handler time includes upstream storage. Persistence measures gateway payment
 * settlement; detached waitUntil work is excluded. Unobserved phases are null. */
class PhaseTimings {
	readonly startedAt = performance.now();
	private readonly api: Record<string, number> = {};
	/** Named gateway steps inside the phases; each name is a fixed label. */
	private readonly steps = new Map<string, number>();
	/** Milliseconds from request start to named points; the gap to the tool's start is mount and dispatch. */
	private readonly marks: Record<string, number> = {};
	readonly phases: Record<Phase, number | null> = {
		auth: null,
		policy: null,
		catalogResolution: null,
		handler: null,
		persistence: null,
	};
	add(phase: Phase, startedAt: number): void {
		this.phases[phase] =
			(this.phases[phase] ?? 0) + Math.max(0, performance.now() - startedAt);
	}
	async measure<T>(phase: Phase, operation: () => Promise<T>): Promise<T> {
		const startedAt = performance.now();
		try {
			return await operation();
		} finally {
			this.add(phase, startedAt);
		}
	}
	async step<T>(name: string, operation: () => Promise<T>): Promise<T> {
		const startedAt = performance.now();
		try {
			return await operation();
		} finally {
			if (this.steps.has(name) || this.steps.size < MAX_STEPS)
				this.steps.set(
					name,
					(this.steps.get(name) ?? 0) +
						Math.max(0, performance.now() - startedAt),
				);
		}
	}
	mark(name: string): void {
		this.marks[name] = performance.now() - this.startedAt;
	}
	/** Longest steps first, whole milliseconds. */
	slowestSteps(limit = REPORTED_STEPS): Array<[string, number]> {
		return [...this.steps]
			.sort((a, b) => b[1] - a[1])
			.slice(0, limit)
			.map(([name, ms]) => [name, Math.round(ms)]);
	}
	/** Whole-millisecond phases and longest steps, for the log line of a slow call. */
	slowReport() {
		const slowest = this.slowestSteps();
		return {
			phaseMs: Object.fromEntries(
				Object.entries(this.phases).map(([name, ms]) => [
					name,
					ms === null ? null : Math.round(ms),
				]),
			),
			stepMs: Object.fromEntries(slowest),
			markMs: Object.fromEntries(
				Object.entries(this.marks).map(([name, ms]) => [name, Math.round(ms)]),
			),
			...(slowest[0] ? { slowestStep: slowest[0][0] } : {}),
		};
	}
	/** Accept only content-free create diagnostics from the API binding. */
	recordApi(header: string): void {
		for (const entry of header.split(",")) {
			const match =
				/^\s*(output-(?:workspace|envelope|storage|editor));dur=(\d+(?:\.\d+)?)\s*$/.exec(
					entry,
				);
			if (!match) continue;
			const duration = Number(match[2]);
			if (Number.isFinite(duration))
				this.api[match[1]!] = (this.api[match[1]!] ?? 0) + duration;
		}
	}
	snapshot() {
		return {
			unit: "ms",
			...this.phases,
			...(Object.keys(this.api).length ? { api: { ...this.api } } : {}),
			...(this.steps.size
				? { steps: Object.fromEntries(this.slowestSteps()) }
				: {}),
			total: Math.max(0, performance.now() - this.startedAt),
		};
	}
}

export function requestPhaseTimings(context: object): PhaseTimings {
	let timings = requests.get(context);
	if (!timings) {
		timings = new PhaseTimings();
		requests.set(context, timings);
	}
	return timings;
}

export class GatewayStepDeadlineError extends Error {
	constructor(
		readonly step: string,
		readonly deadlineMs: number,
	) {
		super(`Gateway step ${step} exceeded ${deadlineMs}ms`);
		this.name = "GatewayStepDeadlineError";
	}
}

/** Name a gateway step in the request's timings; without a request context it just runs. */
export function timedStep<T>(
	context: { ctx?: object } | undefined,
	name: string,
	operation: () => Promise<T>,
): Promise<T> {
	return context?.ctx
		? requestPhaseTimings(context.ctx).step(name, operation)
		: operation();
}

/**
 * Time a gateway lookup and stop waiting for it after `deadlineMs`. The late
 * answer is dropped; callers already treat a thrown lookup as "unavailable" and
 * refuse the call with a retryable result before any side effect.
 */
export function boundedStep<T>(
	context: { ctx?: object } | undefined,
	name: string,
	operation: () => Promise<T>,
	deadlineMs = GATEWAY_STEP_DEADLINE_MS,
): Promise<T> {
	return timedStep(context, name, async () => {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const pending = Promise.resolve().then(operation);
		try {
			return await Promise.race([
				pending,
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new GatewayStepDeadlineError(name, deadlineMs)),
						deadlineMs,
					);
				}),
			]);
		} finally {
			clearTimeout(timer);
			// A lookup that fails after its deadline must not become an unhandled rejection.
			pending.catch(() => {});
		}
	});
}
