import { Cron } from "croner";

export function nextLocalCronTime(
	expr: string,
	tz: string,
	after: number,
): number {
	if (expr.trim().split(/\s+/).length !== 5) {
		throw new Error("schedule.expr must have five cron fields");
	}
	// Reject numeric offsets as well as unknown names. DST rules require a
	// named zone; UTC is also accepted.
	const invalidTimeZone = "schedule.tz must be an IANA time zone";
	if (/^[+-]/.test(tz)) throw new Error(invalidTimeZone);
	try {
		new Intl.DateTimeFormat("en", { timeZone: tz });
	} catch (error) {
		if (!(error instanceof RangeError)) throw error;
		throw new Error(invalidTimeZone);
	}
	const next = new Cron(expr, { timezone: tz }).nextRun(new Date(after));
	if (!next) throw new Error("schedule.expr has no future occurrence");
	return next.getTime();
}
