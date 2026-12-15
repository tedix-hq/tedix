/** Parse a calendar date at midnight UTC or a full ISO instant with a zone. */
export function parseWorkDate(input: string): number {
	const text = input.trim();
	const match =
		/^(\d{4}-\d{2}-\d{2})(T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d))?$/.exec(
			text,
		);
	if (!match) return NaN;

	// Check the written calendar date before applying any timezone offset.
	const day = new Date(`${match[1]}T00:00:00Z`);
	if (
		!Number.isFinite(day.getTime()) ||
		day.toISOString().slice(0, 10) !== match[1]
	)
		return NaN;

	return match[2] ? Date.parse(text) : day.getTime();
}
