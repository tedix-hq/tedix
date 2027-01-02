// One report per build. A crash or interrupted run must never pass.
const reports = process.argv.slice(2);
if (!reports.length) throw Error("Supply one or more results.jsonl files");
for (const path of reports) {
	const rows = (await Bun.file(path).text())
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const summary = rows.at(-1);
	const trials = rows.filter((row) => typeof row.words === "string");
	const passed = trials.filter((row) => row.pass === true);
	const times = passed.map((row) => row.latency).sort((a, b) => a - b);
	const percentile = (p: number) =>
		times[Math.ceil(times.length * p) - 1] ?? null;
	console.log(
		JSON.stringify({
			path,
			expected: summary.total ?? null,
			attempted: trials.length,
			passed: passed.length,
			prompts: trials.reduce((sum, row) => sum + row.prompts, 0),
			plannerRequests:
				summary.scenario === "calculator"
					? trials.reduce((sum, row) => sum + row.plans, 0)
					: rows.filter((row) => row.unexpected === "/api/chat").length,
			turns:
				summary.scenario === "calculator"
					? trials.map(
							({
								turn,
								before,
								expected,
								after,
								latency,
								elapsedMs,
								sameSession,
								pass,
								timing,
							}) => ({
								turn,
								before,
								expected,
								after,
								latency,
								elapsedMs,
								sameSession,
								pass,
								timing: timing ?? null,
							}),
						)
					: trials.map(({ timing, pass }, i) => ({
							turn: i + 1,
							pass,
							timing: timing ?? null,
						})),
			p50ms: percentile(0.5),
			p95ms: percentile(0.95),
			error: summary.error,
		}),
	);
	if (
		!summary.total ||
		summary.failures !== 0 ||
		trials.length !== summary.total ||
		passed.length !== summary.total
	)
		process.exitCode = 1;
}
