import { GetWorkInteractionResultSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import { safeParseServerResponse } from "./server-response";
import type { LaneResult, LaneResultDeclaration } from "./lane-result-schema";

export type LaneWait = Extract<LaneResult, { outcome: "waiting_on_user" }>;

export class LaneResultWorkMismatchError extends Error {}

/**
 * Checks the echoed fence against the admitted Work revision. A different
 * workItemId is a cross-item mistake and throws. Drift in workVersion,
 * contractVersion or outcomeText is an echo error, not a different contract:
 * the agent was briefed with the admitted values, and settlement compares the
 * admitted revision with the live Work before it writes, so a real contract
 * change still stops settlement there. The admitted values replace the echo
 * and `warn` names each drifted field.
 */
export function reconcileLaneResultFence(
	result: LaneResultDeclaration,
	admitted: Pick<LaneResult, "workItemId" | "workVersion" | "outcomeText"> & {
		contractVersion: number | undefined;
	},
	warn: (message: string) => void,
): LaneResult {
	const show = (value: string | number | undefined) =>
		String(JSON.stringify(value)).slice(0, 120);
	const mismatches = (
		["workItemId", "workVersion", "contractVersion", "outcomeText"] as const
	)
		.filter((field) => result[field] !== admitted[field])
		.map(
			(field) =>
				`${field} expected ${show(admitted[field])}, got ${show(result[field])}`,
		);
	if (result.workItemId !== admitted.workItemId)
		throw new LaneResultWorkMismatchError(
			`Structured lane result names another Work Item: ${mismatches.join("; ")}`,
		);
	const { contractVersion } = admitted;
	if (contractVersion === undefined)
		throw new LaneResultWorkMismatchError(
			"The admitted Work has no acceptance contract to settle a result against",
		);
	if (mismatches.length)
		warn(
			`Structured lane result echo drifted from the admitted Work contract; settling with the admitted values: ${mismatches.join("; ")}`,
		);
	return { ...result, ...admitted, contractVersion };
}

/** A closed card, a missing inbox row, or an agent's reply is not human consent. */
export function laneWaitResponse(
	wait: LaneWait,
	value: unknown,
): string | undefined {
	const parsed = safeParseServerResponse(GetWorkInteractionResultSchema, value);
	if (!parsed.success) return;
	const { request, responses, effectiveState } = parsed.data;
	if (
		request.id !== wait.interactionId ||
		request.orgId !== wait.orgId ||
		request.workItemId !== wait.workItemId ||
		request.requestedFromType !== "user" ||
		request.requestedFromId !== wait.userId ||
		request.version <= wait.requestVersion ||
		request.state !== "resolved" ||
		effectiveState !== "resolved" ||
		responses.hasMore ||
		responses.nextCursor !== null
	)
		return;
	return responses.data.find(
		(response) =>
			response.requestId === request.id &&
			response.resolvesRequest &&
			response.respondedByType === "user" &&
			response.respondedById === wait.userId &&
			["handoff_accepted", "answer", "input_provided"].includes(
				response.responseKind,
			),
	)?.id;
}

/**
 * A request that is no longer open can never produce the verified human
 * response a wait needs: it was cancelled, expired, or closed some other way.
 * The wait releases so the lane re-checks the Work instead of holding forever.
 */
export function laneWaitTerminal(wait: LaneWait, value: unknown): boolean {
	const parsed = safeParseServerResponse(GetWorkInteractionResultSchema, value);
	if (!parsed.success) return false;
	const { request, effectiveState } = parsed.data;
	return (
		request.id === wait.interactionId &&
		request.orgId === wait.orgId &&
		request.workItemId === wait.workItemId &&
		effectiveState !== "open"
	);
}
