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

/**
 * `--expires` accepts a relative duration (`45m`, `72h`, `7d`, `2w`) or an
 * absolute ISO datetime, normalized to the ISO instant the purpose gate stores.
 */
export function expiresToIso(
	raw: string,
	now = Date.now(),
	flag = "--expires",
): string {
	return relativeTimeToIso(raw, now, flag, 1);
}

export function relativeTimeToIso(
	raw: string,
	now: number,
	flag: string,
	direction: 1 | -1,
): string {
	const t = raw.trim();
	const duration = t.match(/^(\d+)\s*([mhdw])$/i);
	let parsed: number;
	if (duration) {
		const unitMs = { m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[
			duration[2]!.toLowerCase() as "m" | "h" | "d" | "w"
		];
		parsed = new Date(now + direction * Number(duration[1]) * unitMs).getTime();
	} else {
		parsed = parseWorkDate(t);
	}
	if (!Number.isFinite(parsed)) {
		throw new Error(
			`${flag} must be a duration (45m, 72h, 7d), a date (YYYY-MM-DD), or an ISO-8601 instant, got "${raw}"`,
		);
	}
	return new Date(parsed).toISOString();
}
