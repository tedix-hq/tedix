import { safeMacTurnTiming } from "../src/mac-turn-timing";

type Span = [start: number, end: number];

function measure(spans: Span[]) {
	if (!spans.length) return;
	let end = -Infinity;
	let ms = 0;
	let overlap = false;
	for (const [from, to] of spans.toSorted(([a], [b]) => a - b)) {
		overlap ||= from < end && to > from;
		ms += Math.max(0, to - Math.max(from, end));
		end = Math.max(end, to);
	}
	return { ms, overlap };
}

type Request = { from: number; to?: number; decodeMs?: number };
type ControllerTiming = NonNullable<ReturnType<typeof safeMacTurnTiming>>;

export function replayTiming(now = () => performance.now()) {
	const requests: Request[] = [];
	const probes: Span[] = [];
	const reports: ControllerTiming[] = [];
	return {
		controller(value: unknown) {
			const report = safeMacTurnTiming(value);
			if (report) reports.push(report);
		},
		async request(fetchResponse: () => Promise<Response>) {
			const request: Request = { from: now() };
			requests.push(request);
			let response: Response;
			try {
				response = await fetchResponse();
			} catch (error) {
				request.to = now();
				throw error;
			}
			if (!response.ok || !response.body) {
				request.to = now();
				return response;
			}
			// Observe the body when the caller consumes it. Don't clone it, read
			// ahead, or treat receipt of headers as completion of the request.
			const json = response.json.bind(response);
			response.json = async () => {
				try {
					const body: unknown = await json();
					if (body && typeof body === "object") {
						const { done, eval_duration: ns } = body as Record<string, unknown>;
						if (
							done === true &&
							typeof ns === "number" &&
							Number.isSafeInteger(ns) &&
							ns >= 0
						)
							request.decodeMs = ns / 1e6;
					}
					return body;
				} finally {
					request.to ??= now();
				}
			};
			return response;
		},
		async verify<T>(check: () => Promise<T>) {
			const from = now();
			try {
				return await check();
			} finally {
				probes.push([from, now()]);
			}
		},
		result(firstCorrectEffectMs: number | null) {
			// These reports have no replay turn ID. Never merge multiple candidates.
			const report = reports.length === 1 ? reports[0] : undefined;
			const phase = (...names: string[]) =>
				measure(
					report?.samples
						.filter(([name]) => names.includes(name))
						.map(([, from, ms]) => [from, from + ms]) ?? [],
				)?.ms ?? null;
			const spans = requests.flatMap(({ from, to }): Span[] =>
				to === undefined ? [] : [[from, to]],
			);
			const requestTime =
				spans.length === requests.length ? measure(spans) : undefined;
			// Ollama supplies a duration, not a start time. With concurrent requests
			// we cannot tell which parts of their decoder durations overlap.
			const decoderMs =
				requestTime?.overlap === false &&
				requests.every(({ decodeMs }) => decodeMs !== undefined)
					? requests.reduce((sum, { decodeMs }) => sum + (decodeMs ?? 0), 0)
					: null;
			return {
				controllerPlanningMs: phase("plan"),
				uiFrameWaitMs: phase("frameWait"),
				freshnessMs: phase("freshness"),
				controllerCompletionCheckMs: phase("completionCheck"),
				observedControllerMs: phase(
					"plan",
					"frameWait",
					"freshness",
					"completionCheck",
				),
				modelRequestMs: requestTime?.ms ?? null,
				decoderMs,
				replayVerificationMs: measure(probes)?.ms ?? null,
				discardedPlans: report?.discardedPlans ?? null,
				firstCorrectEffectMs,
			};
		},
	};
}
