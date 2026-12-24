export function inRange(value: unknown, from: string, to: string) {
	if (typeof value !== "string" || !Number.isFinite(Date.parse(value)))
		throw new Error("Invalid ledger timestamp");
	const time = new Date(value).toISOString();
	return time >= from && time < to;
}
