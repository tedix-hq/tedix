import type { StatusReport } from "./status";
import { stripControlChars } from "./terminal";
import { shortId } from "./work-format";
import { terminalWidth } from "./work-render";

const SHOWN_DELEGATIONS = 5;
const SHOWN_WORK = 5;
/** Line width when the output is piped, so an answer never spills over rows. */
const PIPED_WIDTH = 120;

/** One row: untrusted text on a single line, cut to the width. */
function row(cells: Array<string | undefined>, width: number): string {
	const text = `  ${cells
		.filter((cell) => cell)
		.map((cell) => stripControlChars(cell!).replace(/[\r\n\t]+/g, " "))
		.join("  ")}`;
	if (Bun.stringWidth(text) <= width) return text;
	let line = "";
	for (const char of text) {
		if (Bun.stringWidth(line + char) >= width) break;
		line += char;
	}
	return `${line}…`;
}

/** Pure: the report as JSON, or one short row per thing, what needs a person first. */
export function renderStatusReport(
	report: StatusReport,
	opts: { json: boolean },
): string {
	if (opts.json) return JSON.stringify(report, null, 2);

	const width = terminalWidth() ?? PIPED_WIDTH;
	const lines: string[] = [];
	const section = (title: string, rows: string[], more?: string) => {
		if (lines.length) lines.push("");
		lines.push(title, ...rows);
		if (more) lines.push(`  ${more}`);
	};
	const incomplete = Boolean(report.errors?.length);
	const nothing = incomplete ? "unknown, status incomplete" : "nothing";

	if (report.errors?.length)
		section(
			"Status incomplete",
			report.errors.map((error) => `  ${stripControlChars(error)}`),
		);
	if (report.pendingApprovals.length)
		section(
			"Waiting for your approval",
			report.pendingApprovals.map((approval) =>
				row([approval.homeRunId, approval.summary], width),
			),
			"Approve one: tedix approve <id>",
		);
	else section(`Waiting for your approval: ${nothing}`, []);
	if (report.activeRuns.length)
		section(
			"Running now",
			report.activeRuns.map((run) =>
				row([run.homeRunId, run.label ?? run.status, run.targetTedi], width),
			),
		);
	else lines.push(`Running now: ${nothing}`);

	if (report.recentDelegations.length) {
		const hidden = report.recentDelegations.length - SHOWN_DELEGATIONS;
		section(
			`Recent tedi runs in this conversation${hidden > 0 ? ` (${SHOWN_DELEGATIONS} of ${report.recentDelegations.length})` : ""}`,
			report.recentDelegations
				.slice(0, SHOWN_DELEGATIONS)
				.map((run) =>
					row(
						[
							run.homeRunId ?? run.childRunId,
							(run.status ?? "unknown").padEnd(9),
							run.tedi,
							run.preview,
						],
						width,
					),
				),
			"Read one: tedix run <id>",
		);
	}
	if (report.workQueue?.length)
		section(
			"Open Work, most urgent first",
			report.workQueue
				.slice(0, SHOWN_WORK)
				.map((item) =>
					row([shortId(item.id), item.priority.padEnd(6), item.title], width),
				),
			"See more: tedix work list",
		);
	if (report.runnerProblems?.length)
		section(
			"Runner problems",
			report.runnerProblems.map(
				(runner) =>
					`  ${runner.executor} (${runner.id}): ${runner.reason}${
						runner.restartInSeconds === undefined
							? ""
							: ` (restarts in ${runner.restartInSeconds} s)`
					}`,
			),
		);
	if (report.runnersOff?.length)
		section(`Runners off: ${report.runnersOff.join(", ")}`, []);
	return lines.join("\n");
}
