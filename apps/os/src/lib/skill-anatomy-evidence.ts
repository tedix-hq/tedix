import type { SkillWorkflowStep } from "@tedix/api-contract/schemas/skill-move-schemas";

export type RecordedStepEvidence = {
	/** Step records in the sampled run with this exact name. */
	records: number;
	outcome: "success" | "failure" | "pending" | "mixed";
	durationMs: number | null;
};

/**
 * Exact-name evidence from one run's recorded steps. Dynamic declared steps
 * can never join this map — matching is honest by construction.
 */
export function recordedStepsByName(
	steps: readonly Pick<SkillWorkflowStep, "name" | "outcome" | "durationMs">[],
): Map<string, RecordedStepEvidence> {
	const map = new Map<
		string,
		{ records: number; outcomes: Set<string>; durationMs: number }
	>();
	for (const step of steps) {
		const entry = map.get(step.name) ?? {
			records: 0,
			outcomes: new Set<string>(),
			durationMs: 0,
		};
		entry.records += 1;
		entry.outcomes.add(step.outcome);
		entry.durationMs += step.durationMs ?? 0;
		map.set(step.name, entry);
	}
	return new Map(
		[...map].map(([name, entry]) => [
			name,
			{
				records: entry.records,
				outcome:
					entry.outcomes.size > 1
						? ("mixed" as const)
						: (entry.outcomes.values().next().value as
								| "success"
								| "failure"
								| "pending"),
				durationMs: entry.durationMs > 0 ? entry.durationMs : null,
			},
		]),
	);
}
