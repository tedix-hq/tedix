import { macTurnTimingPrefix, safeMacTurnTiming } from "../src/mac-turn-timing";

const paths = Bun.argv.slice(2);
if (paths.length > 1 || paths[0] === "--help") {
	console.log(
		"Usage: bun apps/desktop/scripts/mac-timing-report.ts [log-file]",
	);
	process.exit(paths.length > 1 ? 1 : 0);
}

const text = await (paths.length ? Bun.file(paths[0]!) : Bun.stdin).text();
const rows = [];
for (const line of text.split("\n")) {
	const start = line.indexOf(macTurnTimingPrefix);
	if (start < 0) continue;
	let value: unknown;
	try {
		value = JSON.parse(line.slice(start + macTurnTimingPrefix.length));
	} catch {
		continue;
	}
	const report = safeMacTurnTiming(value);
	if (!report) continue;
	rows.push({
		Result: report.result,
		"No input reason": report.noInputReason ?? "—",
		"Last step": report.lastStep ?? "—",
		Interruption: report.interruption ?? "—",
		Approval: report.approval ?? "—",
		"Capture age ms": report.captureAgeMs ?? "—",
		"Discard reasons": Object.entries(report.discardReasons)
			.map(([reason, count]) => `${reason}:${count}`)
			.join(" "),
		"Total ms": report.totalMs,
		"First plan ms": report.firstPlanMs ?? "—",
		"First sent ms": report.firstSentMs ?? "—",
		"First effect ms": report.firstEffectMs ?? "—",
		"First effect missing": report.firstEffectMissing ?? "—",
		"Planning ms": report.planningMs,
		"Freshness ms": report.freshnessMs,
		"Discarded plans": report.discardedPlans,
		"Discarded planning ms": report.discardedPlanMs,
		"Sending ms": report.sendingMs,
		"Frame wait ms": report.frameWaitMs,
		"Completion check ms": report.completionCheckMs,
	});
}
if (rows.length) console.table(rows);
else {
	console.error("No Control Mac turn timing lines found.");
	process.exitCode = 1;
}
