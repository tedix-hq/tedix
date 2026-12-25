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
/**
 * Longest a `tools/call` may wait for the gateway (authentication, access,
 * catalog) before its tool starts. A later answer is refused as unavailable
 * with nothing executed, so the caller retries instead of waiting on a stalled
 * dependency. Measured from request start, as `beforeToolMs` is.
 */
export const PRE_TOOL_DEADLINE_MS = 4000;
/**
 * Deadline for a call waiting on a cold load of tool definitions from apps/api
 * (after an activation purge or a deploy). That read took 4 to 9 s on 16 Dec,
 * so the 4 s deadline refused every caller until it landed. Sized to the
 * 12 s upstream attempt budget; the other stages keep their own budgets.
 */
export const PRE_TOOL_COLD_CATALOG_DEADLINE_MS = 12_000;
/**
 * Deadline for a call whose human grant check must wait for apps/api because
 * no verified selection is cached (a new isolate, or a platform admin token).
 * A new API isolate took 4 to 7 s to start the call, then 4 to 8 s to answer
 * it: on 18 and 19 Dec allows landed 13.1 to 16.2 s after request start, past
 * the old 12 s deadline. Minutes after an API deploy a new isolate took about
 * 10 s to start the call and 8 to 9 s to answer it, so allows landed 21 to
 * 23 s after request start (20 Dec), past the 20 s deadline.
 */
export const PRE_TOOL_LIVE_GRANT_DEADLINE_MS = 30_000;
/**
 * Deadline for an external-agent session check with no cached answer. The
 * check started about 2 s after request start and a new API isolate took
 * 6.6 s to answer it (20 Dec), past the old 8 s deadline.
 */
export const PRE_TOOL_LIVE_SESSION_DEADLINE_MS = 12_000;
/** Time left for an auth-stage refusal to reach the caller before the pre-tool deadline refuses the call. */
export const PRE_TOOL_REFUSAL_RESERVE_MS = 250;
const MAX_STEPS = 24;
const REPORTED_STEPS = 8;

/** Server-owned request state; never read timing values from caller headers. */
const requests = new WeakMap<object, PhaseTimings>();

/** Handler time includes upstream storage. Persistence measures gateway payment
 * settlement; detached waitUntil work is excluded. Unobserved phases are null. */
class PhaseTimings {
	constructor(readonly startedAt = performance.now()) {}
	private readonly api: Record<string, number> = {};
	/** Named gateway steps inside the phases; each name is a fixed label. */
	private readonly steps = new Map<string, number>();
	/** Milliseconds from request start to named points; the gap to the tool's start is mount and dispatch. */
	private readonly marks: Record<string, number> = {};
	private toolReached = false;
	private extendedDeadlineMs = 0;
	private refused = false;
	private preToolDeadlineMs: number | undefined;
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
	/** Record the pre-tool deadline so a stage can size its own wait to it. */
	armPreToolDeadline(deadlineMs: number): void {
		this.preToolDeadlineMs = deadlineMs;
	}
	/**
	 * Milliseconds left before the pre-tool deadline, less `reserveMs` so a stage
	 * can answer first. Undefined when the request has no such deadline.
	 */
	preToolBudgetMs(reserveMs = 0): number | undefined {
		if (this.preToolDeadlineMs === undefined || this.toolReached) return;
		return Math.max(
			1,
			this.deadlineFor(this.preToolDeadlineMs) -
				(performance.now() - this.startedAt) -
				reserveMs,
		);
	}
	/**
	 * The gateway is ready to start the tool. False when the pre-tool deadline
	 * already refused the call: the work that outlived it must not run the tool.
	 */
	reachTool(): boolean {
		if (this.refused) return false;
		this.toolReached = true;
		return true;
	}
	/** Give a call waiting on a cold catalog load more time before its tool starts. */
	extendDeadline(ms: number): void {
		this.extendedDeadlineMs = Math.max(this.extendedDeadlineMs, ms);
	}
	deadlineFor(baseMs: number): number {
		return Math.max(baseMs, this.extendedDeadlineMs);
	}
	/** Refuse the call unless its tool already started. */
	refuseBeforeTool(): boolean {
		if (this.toolReached) return false;
		this.refused = true;
		return true;
	}
	/** The caller already has its refusal; what still runs only warms caches. */
	get refusedBeforeTool(): boolean {
		return this.refused;
	}
	/** Longest steps first, whole milliseconds. */
	slowestSteps(limit = REPORTED_STEPS): Array<[string, number]> {
		return [...this.steps]
			.sort((a, b) => b[1] - a[1])
			.slice(0, limit)
			.map(([name, ms]) => [name, Math.round(ms)]);
	}
	/**
	 * Whole-millisecond phases and longest steps, for the log line of a slow call.
	 * `slowestStep` is omitted when no step took a whole millisecond, so a
	 * zero-time step is never named; `slowestPhase` names the longest phase.
	 */
	slowReport() {
		const slowest = this.slowestSteps();
		// Not `auth`: the log pipeline masks any field of that name.
		const phaseMs = Object.fromEntries(
			Object.entries(this.phases).map(([name, ms]) => [
				name === "auth" ? "identity" : name,
				ms === null ? null : Math.round(ms),
			]),
		);
		const slowestPhase = Object.entries(phaseMs).reduce<
			[string, number] | null
		>(
			(longest, [name, ms]) =>
				ms && ms > (longest?.[1] ?? 0) ? [name, ms] : longest,
			null,
		);
		return {
			phaseMs,
			...(Object.keys(this.api).length ? { apiPhaseMs: { ...this.api } } : {}),
			stepMs: Object.fromEntries(slowest),
			markMs: Object.fromEntries(
				Object.entries(this.marks).map(([name, ms]) => [name, Math.round(ms)]),
			),
			...(slowest[0] && slowest[0][1] > 0
				? { slowestStep: slowest[0][0] }
				: {}),
			...(slowestPhase ? { slowestPhase: slowestPhase[0] } : {}),
		};
	}
	/**
	 * Flat fields for a call refused at the pre-tool deadline, so the Workers
	 * log view keeps and filters each one. Each `markAt*Ms` is request start to that mark.
	 * `slowestStep` is the longest gap between marks, named by the mark that
	 * ended it, or `after_<last mark>` while the stage after it was still running.
	 */
	deadlineReport(): {
		beforeToolMs: number;
		slowestStep: string;
		slowestStepMs: number;
	} & Record<`markAt${string}Ms`, number> {
		const elapsed = performance.now() - this.startedAt;
		const marks = Object.entries(this.marks).sort((a, b) => a[1] - b[1]);
		const stages = marks.map(([name, ms], index): [string, number] => [
			name,
			ms - (marks[index - 1]?.[1] ?? 0),
		]);
		const last = marks.at(-1);
		stages.push([
			`after_${last?.[0] ?? "request_start"}`,
			elapsed - (last?.[1] ?? 0),
		]);
		const [slowestStep, slowestStepMs] = stages.reduce((slowest, stage) =>
			stage[1] > slowest[1] ? stage : slowest,
		);
		return {
			beforeToolMs: Math.round(elapsed),
			slowestStep,
			slowestStepMs: Math.round(slowestStepMs),
			...Object.fromEntries(
				marks.map(([name, ms]) => [
					`markAt${name.replace(/(?:^|_)([a-z])/g, (_, c: string) => c.toUpperCase())}Ms`,
					Math.round(ms),
				]),
			),
		};
	}
	/** Accept only content-free Output diagnostics from the API binding. */
	recordApi(header: string): void {
		for (const entry of header.split(",")) {
			const match =
				/^\s*(output-(?:workspace|envelope|storage|editor|resolve|revision|authoring-run));dur=(\d+(?:\.\d+)?)\s*$/.exec(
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

export function requestPhaseTimings(
	context: object,
	startedAt?: number,
): PhaseTimings {
	let timings = requests.get(context);
	if (!timings) {
		timings = new PhaseTimings(startedAt);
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

/**
 * Run the gateway stages of a `tools/call` with a deadline of
 * {@link PRE_TOOL_DEADLINE_MS} from request start. The stages call `reachTool`
 * once the tool is about to start, which ends the deadline. If it passes first,
 * the caller gets `refusal` and the stages keep running in the background to
 * warm caches; they refuse to start the tool, so a retry cannot repeat it.
 */
export async function withPreToolDeadline(
	ctx: ExecutionContext,
	stages: () => Promise<Response>,
	refusal: (report: ReturnType<PhaseTimings["deadlineReport"]>) => Response,
	deadlineMs = PRE_TOOL_DEADLINE_MS,
): Promise<Response> {
	const timings = requestPhaseTimings(ctx);
	timings.armPreToolDeadline(deadlineMs);
	// A cold catalog load may extend the deadline after it was armed.
	const remaining = () =>
		timings.deadlineFor(deadlineMs) - (performance.now() - timings.startedAt);
	if (remaining() <= 0 && timings.refuseBeforeTool())
		return refusal(timings.deadlineReport());

	const pending = stages();
	const settled = pending.then(
		() => undefined,
		() => undefined,
	);
	let timer: ReturnType<typeof setTimeout> | undefined;
	let refused = false;
	const expired = new Promise<Response>((resolve) => {
		const arm = () => {
			timer = setTimeout(
				() => {
					if (remaining() > 1) return arm();
					refused = timings.refuseBeforeTool();
					if (refused) resolve(refusal(timings.deadlineReport()));
				},
				Math.max(0, remaining()),
			);
		};
		arm();
	});
	try {
		return await Promise.race([pending, expired]);
	} finally {
		clearTimeout(timer);
		if (refused) ctx.waitUntil(settled);
	}
}
