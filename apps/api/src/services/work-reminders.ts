/** Titles used by automated dispatch and receipt follow-ups. */
export function isWorkReminder(title: string) {
	return /^(?:reminder\b|dispatch\s+(?!a new\b)|resolve rejected (?:follow[- ]up|(?:continuation )?receipt)\b)/i.test(
		title.trim(),
	);
}
