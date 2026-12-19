/**
 * Report which other agent sessions recently touched your paths. The scan
 * reads local Git history and contacts remotes only if you pass `--fetch`.
 * `tedix who --paths <files>` is the supported CLI command for the same scan.
 *
 * Run `bun packages/cli/src/neighbours.ts` from the repository root to scan
 * uncommitted paths, or pass `--paths a.ts,b/`, `--hours 48`, or `--json`.
 */
import {
	changedPaths,
	coverageNote,
	gitRunner,
	resolveScan,
} from "./neighbour-git";
import {
	attributedCommitCount,
	buildReport,
	type NeighbourRow,
	readCommits,
} from "./neighbour-scan";
import { unknownOptionError } from "./unknown-option";

export function parseArgs(argv: string[]) {
	const args = {
		fetch: false,
		hours: 24,
		json: false,
		paths: [] as string[],
		session: "",
	};
	for (let index = 0; index < argv.length; index += 1) {
		const value = argv[index] ?? "";
		if (["--hours", "--session", "--paths"].includes(value)) {
			const next = argv[index + 1];
			if (!next?.trim() || next.startsWith("--"))
				throw new Error(`${value} requires a value`);
		}
		if (value === "--json") args.json = true;
		else if (value === "--fetch") args.fetch = true;
		else if (value === "--hours") {
			const raw = String(argv[++index] ?? "").trim();
			args.hours = /^(?:\d+(?:\.\d+)?|\.\d+)$/.test(raw)
				? Number(raw)
				: Number.NaN;
		} else if (value === "--session")
			args.session = String(argv[++index] ?? "");
		else if (value === "--paths")
			args.paths = String(argv[++index] ?? "")
				.split(",")
				.map((entry) => entry.trim())
				.filter(Boolean);
		else if (!value.startsWith("--")) args.paths.push(value);
		else
			throw unknownOptionError("neighbours", value, [
				"--json",
				"--fetch",
				"--hours",
				"--session",
				"--paths",
			]);
	}
	if (
		!Number.isFinite(args.hours) ||
		args.hours <= 0 ||
		args.hours > Number.MAX_SAFE_INTEGER
	)
		args.hours = 24;
	return args;
}

/**
 * `attributed` counts commits carrying any agent identity; `null` means it
 * was not counted. `coverage` describes which revisions the scan read.
 */
export function render(
	report: NeighbourRow[],
	{
		hours,
		scope,
		attributed = null,
		coverage = "",
	}: {
		hours: number;
		scope: string[];
		attributed?: number | null;
		coverage?: string;
	},
): string {
	const footer = coverage ? ["", coverage] : [];
	if (report.length === 0) {
		if (attributed === 0) {
			return [
				`No commit in the last ${hours}h carries an agent identity, so this`,
				"cannot tell you whether anyone is nearby — only that the repository",
				"does not record it. Agent commits are recognised by an",
				"`Agent-Session:` trailer, or by the `Co-Authored-By:` line Claude",
				"Code, Codex and Cursor add to their own commits.",
				...footer,
			].join("\n");
		}
		return [
			`No other agent touched ${
				scope.length ? "these paths" : "this repo"
			} in the last ${hours}h.`,
			...footer,
		].join("\n");
	}
	const lines = [
		`${report.length} other agent session${
			report.length === 1 ? "" : "s"
		} touched your paths in the last ${hours}h:`,
		"",
	];
	for (const row of report) {
		// A busy session can carry a dozen Work Items. Printing every UUID turns
		// the one line a reader scans into a wall, so show enough to go look and
		// count the rest.
		const shown = row.workItems.slice(0, 3).map((id) => id.slice(0, 8));
		const rest = row.workItems.length - shown.length;
		const items = row.workItems.length
			? `[${shown.join(", ")}${rest > 0 ? `, +${rest} more` : ""}]`
			: "[no Work-Item trailer]";
		// A co-author-tier row is a real neighbour identified less precisely; say
		// so rather than let it read as a session key.
		const tier = row.tier === "coauthor" ? "  ~" : "";
		lines.push(
			`  ${row.session}  ${row.commits} commit${
				row.commits === 1 ? "" : "s"
			}  ${items}${tier}`,
		);
		for (const path of row.paths.slice(0, 8)) lines.push(`      ${path}`);
		if (row.paths.length > 8)
			lines.push(`      … ${row.paths.length - 8} more`);
		lines.push("");
	}
	if (report.some((row) => row.tier === "coauthor")) {
		lines.push(
			"~ identified from the harness's own Co-Authored-By trailer plus the commit",
			"  author, because those commits carry no Agent-Session. Same neighbour,",
			"  coarser identity: two sessions of one harness by one author merge.",
			"",
		);
	}
	lines.push(
		"Overlap is not automatically a conflict — two agents may correctly touch one",
		"hot file. Read their Work Item before you start, or narrow your scope:",
		"`tedix work context <id>` and `tedix work resource-list`.",
		...footer,
	);
	return lines.join("\n");
}

function main() {
	const args = parseArgs(process.argv.slice(2));
	const run = gitRunner(process.cwd());
	const scope = args.paths.length > 0 ? args.paths : changedPaths(run);
	const mySession = args.session || process.env.TEDIX_AGENT_SESSION || "";
	// Opt-in only, and never fatal: a failed fetch leaves the on-disk tracking
	// refs in place and the coverage line already says they may be stale.
	let fetched = false;
	if (args.fetch) {
		try {
			run(["fetch", "--quiet", "--all"]);
			fetched = true;
		} catch {
			fetched = false;
		}
	}
	const scan = resolveScan(run);
	const coverage = coverageNote(scan);
	const commits = readCommits(run, args.hours, scan);
	const report = buildReport(commits, scope, mySession);
	const attributed = attributedCommitCount(commits);
	if (args.json) {
		console.log(
			JSON.stringify(
				{
					hours: args.hours,
					scope,
					attributed,
					coverage,
					fetched: args.fetch ? fetched : null,
					remoteRefs: scan.remoteRefs.length,
					neighbours: report,
				},
				null,
				2,
			),
		);
	} else {
		if (args.fetch && !fetched) {
			console.log("--fetch failed; scanning the refs already on disk.");
		}
		console.log(
			render(report, { hours: args.hours, scope, attributed, coverage }),
		);
	}
	// Advisory: never fail a caller's pipeline over an overlap.
	process.exit(0);
}

if (import.meta.main) main();
