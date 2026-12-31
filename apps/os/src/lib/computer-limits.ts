import {
	type ComputerLimits,
	ComputerLimitsSchema,
	DEFAULT_COMPUTER_LIMITS,
} from "@tedix/api-contract/schemas/computer-limits";

export type ComputerLimitId =
	| "minFreeDiskGB"
	| "minFreeMemoryGiB"
	| "maxRuns"
	| "startBelowGB"
	| "stopAboveGB";

/** The limits people change on the settings page; the rest stay in the policy. */
export const COMPUTER_LIMIT_FIELDS: readonly {
	id: ComputerLimitId;
	title: string;
	description: string;
	unit: string;
}[] = [
	{
		id: "minFreeDiskGB",
		title: "Free disk space to keep",
		description: "Computers start no new tasks below this.",
		unit: "GB",
	},
	{
		id: "minFreeMemoryGiB",
		title: "Free memory to keep",
		description: "Computers start no new tasks below this.",
		unit: "GB",
	},
	{
		id: "maxRuns",
		title: "Tasks at once",
		description: "The most tasks one computer runs at the same time.",
		unit: "",
	},
	{
		id: "startBelowGB",
		title: "Start cleaning up",
		description:
			"Below this much free disk space, computers remove leftover files from finished tasks.",
		unit: "GB",
	},
	{
		id: "stopAboveGB",
		title: "Stop cleaning up",
		description: "Cleanup ends once this much disk space is free.",
		unit: "GB",
	},
];

const isCleanup = (id: ComputerLimitId) =>
	id === "startBelowGB" || id === "stopAboveGB";

export function computerLimitValue(
	limits: ComputerLimits | null | undefined,
	id: ComputerLimitId,
) {
	return id === "startBelowGB" || id === "stopAboveGB"
		? limits?.cleanup?.[id]
		: limits?.[id];
}

/** The limits with one value changed, or null when that value is not allowed. */
export function withComputerLimit(
	limits: ComputerLimits | null | undefined,
	id: ComputerLimitId,
	value: number,
): ComputerLimits | null {
	const next = isCleanup(id)
		? { ...limits, cleanup: { ...limits?.cleanup, [id]: value } }
		: { ...limits, [id]: value };
	const { startBelowGB, stopAboveGB } = {
		...DEFAULT_COMPUTER_LIMITS.cleanup,
		...next.cleanup,
	};
	if (isCleanup(id) && startBelowGB > stopAboveGB) return null;
	const parsed = ComputerLimitsSchema.safeParse(next);
	return parsed.success ? parsed.data : null;
}

/** What changed between two sets of limits, for the settings history. */
export function diffComputerLimits(
	previous: ComputerLimits | null | undefined,
	next: ComputerLimits | null | undefined,
): string[] {
	const lines = COMPUTER_LIMIT_FIELDS.flatMap(({ id, title, unit }) => {
		const usual = computerLimitValue(DEFAULT_COMPUTER_LIMITS, id);
		const before = computerLimitValue(previous, id) ?? usual;
		const after = computerLimitValue(next, id) ?? usual;
		return before === after
			? []
			: [`${title}: ${before} → ${after}${unit ? ` ${unit}` : ""}`];
	});
	return lines.length ||
		JSON.stringify(previous ?? {}) === JSON.stringify(next ?? {})
		? lines
		: ["Changed cleanup details for connected computers"];
}
