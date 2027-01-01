const DAY_MS = 86_400_000;

export function goalPace(metric, today) {
	if (!metric) return { status: "missing", reason: "noPlan" };
	const { baseline, baselineDate, target, targetDate } = metric.plan;
	const elapsed = Date.parse(today) - Date.parse(baselineDate);
	const duration = Date.parse(targetDate) - Date.parse(baselineDate);
	const fraction = Math.min(1, Math.max(0, elapsed / duration));
	const planned =
		fraction === 1 ? target : baseline + fraction * (target - baseline);
	const latest = metric.readings[0];
	if (today < baselineDate)
		return { planned, status: "notStarted", reason: "upcoming" };
	if (!latest) return { planned, status: "missing", reason: "noReading" };
	if (Date.parse(today) - Date.parse(latest.date) > 7 * DAY_MS)
		return { planned, status: "risk", reason: "stale" };
	const direction = target < baseline ? -1 : 1;
	if ((latest.value - planned) * direction < 0)
		return { planned, status: "risk", reason: "behind" };
	return {
		planned,
		status: (latest.value - target) * direction >= 0 ? "reached" : "onPace",
	};
}
