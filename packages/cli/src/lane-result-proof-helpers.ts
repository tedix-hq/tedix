import { CliReadError } from "./hooks/cli-json-read";
import { isObject } from "./hooks/hook-json";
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

/** Tedix's own words for refusing a result, taken whole from the CLI's JSON error. */
export function resultRefusalReason(message: string): string {
	let text = message;
	try {
		const error: unknown = JSON.parse(message.slice(message.indexOf("{")));
		if (isObject(error) && typeof error.message === "string")
			text = error.message;
	} catch {
		// A long error is cut short and no longer parses; keep what arrived.
	}
	return (text.match(/NOT_READY:[\s\S]*/)?.[0] ?? text)
		.replace(/\s+/g, " ")
		.replace(/[\s—-]+$/, "")
		.slice(0, 600);
}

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
