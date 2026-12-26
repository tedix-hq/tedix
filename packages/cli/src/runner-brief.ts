/** Where a runner's own rules begin and end around the task in a message it sends. */
export const TASK_START = "\nAccepted outcome: ";
export const TASK_END = "\n\nStanding rules: ";
/** Opens the reporting rules that close a brief and each follow-up. */
export const REPORTING_RULES = "For a fault in this runner itself, ";

/** The task in a runner's message; any other text comes back whole. */
export function taskText(message: string): string {
	const start = message.indexOf(TASK_START);
	const end = message.indexOf(TASK_END, start);
	if (start >= 0 && end >= 0)
		return message.slice(start + TASK_START.length, end);
	const rules = message.indexOf(`\n${REPORTING_RULES}`);
	return rules >= 0 ? message.slice(0, rules) : message;
}
