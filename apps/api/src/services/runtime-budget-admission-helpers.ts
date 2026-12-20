import { isolateColo } from "@tedix/worker-kit/colo";

/**
 * Content-free phase timing for inference admission.
 *
 * The runtime's `inference_authorize` marker measured this RPC at 505-1469ms
 * per provider request, awaited before EVERY model round, and showed the cost
 * does not track payload size — so it is handler latency, not runtime work.
 * This names which part of it is responsible. Join to the runtime marker on
 * `runId`.
 *
 * `readMs` replaced the separate `entitlementMs`/`policyMs` spans when those
 * reads became one batch. Keeping two fields would have reported the whole
 * batch under whichever await was wrapped first and ~0 for the other, which
 * reads as "the policy cost vanished" when only the phase boundary moved.
 * Against the serial baseline (187ms entitlement + 713ms policies, totalMs
 * 1321-1388) the honest comparison is `readMs` against their sum, and `totalMs`
 * against `totalMs`.
 *
 * Identifiers and durations only; never the request body or its token estimates.
 */
export function markAdmission(input: {
	runId: string | null;
	organizationId: string;
	mode: string;
	outcome: string;
	readMs: number;
	reserveMs: number;
	/** Inside reserveMs: the rate read still pending after the reads, the wallet hold, the fence write. */
	estimateMs: number;
	holdMs: number;
	fenceMs: number;
	totalMs: number;
}): void {
	try {
		console.log(
			JSON.stringify({
				_tr: "authorize_inference_api",
				...input,
				colo: isolateColo() ?? "pending",
			}),
		);
	} catch {
		/* marker is best-effort */
	}
}

/** Start work early without leaving an unhandled rejection if its result is never used. */
export function settle<T>(
	promise: Promise<T>,
): Promise<{ ok: true; value: T } | { ok: false; error: unknown }> {
	return promise.then(
		(value) => ({ ok: true as const, value }),
		(error: unknown) => ({ ok: false as const, error }),
	);
}

export function unwrap<T>(
	result: { ok: true; value: T } | { ok: false; error: unknown },
): T {
	if (!result.ok) throw result.error;
	return result.value;
}
