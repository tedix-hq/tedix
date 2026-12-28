/** When the runtime Worker called the object; a time for the log, never trusted. */
export const OBJECT_CALLED_AT_HEADER = "X-Tedix-Object-Called-At";

let firstBuildAt: number | undefined;

/** When this object was built, was ready, and received each request. */
interface ObjectStart {
	builtAt: number;
	/** Time since the first object was built in this instance; 0 is a first build. */
	instanceAgeMs: number;
	startingAt?: number;
	readyAt?: number;
	served: boolean;
}
const starts = new WeakMap<DurableObjectState, ObjectStart>();
const arrivals = new WeakMap<
	Request,
	{ at: number; start: ObjectStart | undefined; fresh: boolean }
>();

export function markObjectBuilt(ctx: DurableObjectState): void {
	const builtAt = Date.now();
	firstBuildAt ??= builtAt;
	starts.set(ctx, {
		builtAt,
		instanceAgeMs: builtAt - firstBuildAt,
		served: false,
	});
}

export function markObjectStart(
	ctx: DurableObjectState,
	step: "startingAt" | "readyAt",
): void {
	const start = starts.get(ctx);
	if (start) start[step] = Date.now();
}

export function markRequestArrived(
	ctx: DurableObjectState,
	request: Request,
): void {
	const start = starts.get(ctx);
	arrivals.set(request, {
		at: Date.now(),
		start,
		fresh: start !== undefined && !start.served,
	});
	if (start) start.served = true;
}

/** Milliseconds up to a request's arrival; the start-up steps only on a fresh object. */
export function requestStartSteps(
	request: Request,
): Record<string, number | boolean> {
	const arrival = arrivals.get(request);
	if (!arrival) return {};
	const { at, start, fresh } = arrival;
	const calledAt = Number(request.headers.get(OBJECT_CALLED_AT_HEADER));
	return {
		freshObject: fresh,
		// From the call until a fresh object is built, or a running one answers.
		// Two machines' clocks, so a few milliseconds can be off either way.
		...(calledAt > 0
			? { callWaitMs: (fresh && start ? start.builtAt : at) - calledAt }
			: {}),
		...(fresh && start ? { instanceAgeMs: start.instanceAgeMs } : {}),
		...(start ? { objectAgeMs: at - start.builtAt } : {}),
		...(fresh && start?.startingAt !== undefined && start.readyAt !== undefined
			? {
					buildMs: start.startingAt - start.builtAt,
					startMs: start.readyAt - start.startingAt,
				}
			: {}),
	};
}

export function msSinceArrival(request: Request): number | undefined {
	const arrival = arrivals.get(request);
	return arrival && Date.now() - arrival.at;
}
