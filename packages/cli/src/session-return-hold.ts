import { readSource } from "./dispatcher-health-source";
import { workLapsedBetween } from "./work-attempt-store";

/** How long a session may take its item back once this computer is online. */
const SESSION_RETURN_MS = 10 * 60_000;

/**
 * Items whose own session on this computer lost its Attempt while the runner
 * could not reach Tedix. On 29 Dec 2026 a 47-minute outage ended such Attempts
 * and the runner gave the items away within a minute of the return, while the
 * sessions still worked on them. After ten minutes normal routing applies.
 */
export function sessionReturnHold(directory: string, now = Date.now()) {
	const gap = readSource(directory)?.contact?.gap;
	if (!gap) return;
	const until = Date.parse(gap.to) + SESSION_RETURN_MS;
	if (!(now < until)) return;
	const items = workLapsedBetween(Date.parse(gap.from), Date.parse(gap.to));
	if (!items.size) return;
	return {
		items,
		until,
		reason: `This computer was offline and the session working on this item lost its Attempt. The session can start it again until ${new Date(until).toISOString()}; then any runner may take it`,
	};
}
