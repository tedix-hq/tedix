import { CliReadError } from "./hooks/cli-json-read";
import type { DispatchItem } from "./lane-dispatch-projection";

export class LaneSkillProofReadError extends Error {}

export class LaneResultRevisionError extends Error {}

/**
 * Tedix validated this run's declared result and refused it. Retrying the
 * same write fails the same way while the lease lapses, and the expired
 * Attempt relaunches the run; on 2 Dec 2026 one Work looped like this for
 * hours. The Attempt settles failed with the refusal recorded instead.
 */
export class LaneResultRefusedError extends Error {}

export function permanentSkillProofFailure(error: unknown): boolean {
	if (!(error instanceof CliReadError)) return false;
	return (
		["NOT_FOUND", "FORBIDDEN", "BAD_REQUEST"].includes(error.code ?? "") ||
		(error.code === undefined &&
			(error.message === "Tedix CLI read failed (exit 2)" ||
				error.message.includes("Tedix CLI read failed (exit 1): no skill ")))
	);
}

/** The fence fields a lane result echoes; the brief shows exactly these. */
export function admittedLaneFence(
	item: Pick<DispatchItem, "id" | "version" | "title" | "acceptanceContract">,
) {
	return {
		workItemId: item.id,
		workVersion: item.version,
		contractVersion: item.acceptanceContract?.version,
		outcomeText: item.acceptanceContract?.doneLooksLike ?? item.title,
	};
}
