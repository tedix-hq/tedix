/** When this object was built, was ready, and received each request. */
interface ObjectStart {
	builtAt: number;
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
	starts.set(ctx, { builtAt: Date.now(), served: false });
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
	return {
		freshObject: fresh,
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
