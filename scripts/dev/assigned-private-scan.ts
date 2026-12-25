/**
 * The publication scan for assigned-checks.ts. It runs in its own container
 * from a checkout of origin/main, because it holds the private rules: the
 * candidate is only read, one commit at a time, and none of its code loads.
 * Exit status 3 means findings; every other failure means the scan did not run.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { scanCommits, scanTrackedFiles } from "../oss/secret-scan";
import { requirePrivateScanRules } from "../oss/secret-scan-rules";

const [checkout = "", base = "", head = ""] = process.argv.slice(2);
if (!checkout || ![base, head].every((sha) => /^[a-f0-9]{40}$/.test(sha)))
	throw new Error("Expected a checkout and two exact commits");
if (existsSync("/rules.json")) requirePrivateScanRules("/rules.json");
const git = (...args: string[]) => {
	const result = spawnSync("git", ["-C", checkout, ...args], {
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
	});
	if (result.status !== 0) throw new Error(`git ${args[0]} failed`);
	return result.stdout;
};

let previous = base;
const found = new Set<string>();
const commits = git("rev-list", "--reverse", `${base}..${head}`).trim();
for (const commit of commits.split("\n")) {
	git("checkout", "--quiet", "--detach", commit);
	const paths = git(
		"diff",
		"--name-only",
		"--no-renames",
		"-z",
		previous,
		commit,
	)
		.split("\0")
		.filter(Boolean);
	for (const { path, line } of [
		...scanCommits(checkout, [{ base: previous, head: commit }]),
		...scanTrackedFiles(checkout, { paths }),
	])
		found.add(line ? `${path}:${line}` : path);
	previous = commit;
}
if (found.size) {
	// A private rule's name can name a customer, so only the places are shown.
	console.log(
		`Not publishable: ${[...found].join(", ")}. Run bun run scan:secrets for the rule.`,
	);
	process.exit(3);
}
