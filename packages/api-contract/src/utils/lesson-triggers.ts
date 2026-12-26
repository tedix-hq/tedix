import type { LessonTriggers } from "../schemas/agent-session-lessons";

const LABELS: [keyof LessonTriggers, string][] = [
	["pathGlobs", "Files"],
	["commands", "Commands"],
	["keywords", "Words"],
	["repos", "Only in repositories"],
	["organizations", "Only in organizations"],
];

/** What brings a rule up, one line per kind, for a person deciding on it. */
export function lessonTriggerLines(
	triggers: LessonTriggers | null | undefined,
): string[] {
	const lines = LABELS.flatMap(([key, label]) =>
		triggers?.[key]?.length ? [`${label}: ${triggers[key].join(", ")}`] : [],
	);
	return lines.length ? lines : ["No files, commands or words"];
}
