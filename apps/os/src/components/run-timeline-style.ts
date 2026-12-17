import type { SkillWorkflowTimelineEvent } from "@tedix/api-contract/schemas/skill-run-schemas";

// Each lane gets its own hue so parallel work reads apart; red stays reserved
// for failures and pending calls are hollow.
const laneHues = ["blue", "violet", "amber", "teal"] as const;
export const laneHue = (index: number) => laneHues[index % laneHues.length]!;
export const barHue = (
	outcome: SkillWorkflowTimelineEvent["outcome"],
	hue: (typeof laneHues)[number],
) => (outcome === "failure" ? "red" : hue);

export const outcomeLabel = (outcome: SkillWorkflowTimelineEvent["outcome"]) =>
	outcome === "failure"
		? "Failed"
		: outcome === "pending"
			? "Waiting"
			: "Finished";

export function barStyle(
	outcome: SkillWorkflowTimelineEvent["outcome"],
	laneColor: (typeof laneHues)[number],
	wait: boolean,
) {
	const hue = `var(--tedix-hue-${barHue(outcome, laneColor)})`;
	if (outcome === "failure") return { backgroundColor: hue };
	if (outcome === "pending")
		return { borderColor: hue, borderStyle: "dashed", borderWidth: 2 };
	return {
		backgroundColor: hue,
		...(wait
			? {
					backgroundImage:
						"repeating-linear-gradient(135deg, transparent, transparent 4px, var(--color-kumo-base) 4px, var(--color-kumo-base) 6px)",
				}
			: {}),
	};
}

export function isReferenceCoordinate(value: string) {
	return /(?:[0-9a-f]{8}-[0-9a-f-]{27}|:\/\/|^[^ ]+[:/][^ ]+$)/i.test(value);
}
