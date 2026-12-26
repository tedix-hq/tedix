import { spawnSync } from "node:child_process";
import { detachedGitEnv } from "../oss/git-env";

// The push queue runs this from a copy of origin/main's scripts, where no
// packages are installed. Import only Node modules and other scripts.
const policyPath = "scripts/dev/assigned-publish-policy.json";
/**
 * Which changes need a review before they are published. Everything else is
 * published first and checked after.
 *
 * Judge an area by where a rule is enforced, not by what a screen offers: a
 * button cannot give anyone more rights than the server allows. So `everyday`
 * takes screens and tests whole, but names each server and shared file that
 * only counts, formats or words things. A file name does not show whether
 * server code decides who may see or change something, so server code nobody
 * listed needs a review. `review` wins over `everyday`: it names the sensitive
 * parts of the everyday areas. A `.test.ts` file changes nothing people can
 * do, so only an area with `tests` holds it back.
 */
type Area = { reason: string; paths: string[]; tests?: true };
type Policy = { version: 4; review: Area[]; everyday: Area[] };

/** Throws on anything but the exact form, so an unreadable list means review. */
function parsePolicy(text: string): Policy {
	const policy = JSON.parse(text) as Policy;
	const exact = (value: object, keys: string[]) =>
		Object.keys(value).every((key) => keys.includes(key));
	const areas = (value: unknown, keys: string[]) =>
		Array.isArray(value) &&
		value.length > 0 &&
		value.every(
			(area: Area) =>
				exact(area, keys) &&
				typeof area.reason === "string" &&
				area.reason !== "" &&
				(area.tests === undefined || area.tests === true) &&
				Array.isArray(area.paths) &&
				area.paths.length > 0 &&
				area.paths.every((path) => typeof path === "string" && path !== ""),
		);
	if (
		policy.version !== 4 ||
		!exact(policy, ["version", "review", "everyday"]) ||
		!areas(policy.review, ["reason", "tests", "paths"]) ||
		!areas(policy.everyday, ["reason", "paths"])
	)
		throw new Error("The rule list has an unknown form");
	return policy;
}

/** Why a path needs a review, or undefined for an everyday one. */
function pathJudge(policy: Policy) {
	const review = policy.review.map((area) => ({
		...area,
		patterns: area.paths.map((pattern) => new RegExp(pattern, "i")),
	}));
	const everyday = policy.everyday.flatMap((area) =>
		area.paths.map((pattern) => new RegExp(pattern)),
	);
	return (path: string) => {
		const isTest = /\.test\.tsx?$/.test(path);
		const area = review.find(
			({ tests, patterns }) =>
				(tests || !isTest) && patterns.some((pattern) => pattern.test(path)),
		);
		if (area) return area.reason;
		return everyday.some((pattern) => pattern.test(path))
			? undefined
			: "Not in an everyday area";
	};
}

/** Read objects from the runner's source repository, never the candidate's files or index. */
export function assignedPublishReviewReason(input: {
	repo: string;
	base: string;
	head: string;
	risk: unknown;
	workItemId: string;
	session: string;
}): string | undefined {
	const { repo, base, head, risk, workItemId, session } = input;
	if (risk !== "low" && risk !== "medium")
		return "High, critical or unknown Work risk";
	if (!workItemId || !session) return "Missing Work or session identity";
	if (![base, head].every((sha) => /^[0-9a-f]{40}$/.test(sha)) || base === head)
		return "No exact candidate range";
	const git = (args: string[]) => {
		const result = spawnSync("git", ["--no-replace-objects", ...args], {
			cwd: repo,
			env: detachedGitEnv(),
			encoding: "utf8",
			timeout: 30_000,
			maxBuffer: 16 * 1024 * 1024,
		});
		if (result.status !== 0) throw new Error(result.stderr);
		return args.includes("-z") ? result.stdout : result.stdout.trim();
	};
	try {
		// Other pushes fetch into this repository, so main may be ahead already.
		// The push itself refuses a base that is no longer main's tip.
		git(["merge-base", "--is-ancestor", base, "refs/remotes/origin/main"]);
		const reviewReason = pathJudge(
			parsePolicy(git(["show", `${base}:${policyPath}`])),
		);
		const history = git([
			"rev-list",
			"--reverse",
			"--parents",
			`${base}..${head}`,
		]);
		let parent = base;
		for (const commit of history.split("\n")) {
			const [sha, previous, ...more] = commit.split(" ");
			if (!sha || previous !== parent || more.length)
				return "The candidate is not a linear continuation of origin/main";
			for (const [name, expected] of [
				["Work-Item", workItemId],
				["Agent-Session", session],
			] as const) {
				const value = git([
					"show",
					"-s",
					`--format=%(trailers:key=${name},valueonly,unfold)`,
					sha,
				]);
				if (value !== expected)
					return `A commit does not have this Attempt's ${name} trailer`;
			}
			const changes = git([
				"diff-tree",
				"--no-ext-diff",
				"--no-renames",
				"--no-commit-id",
				"--raw",
				"-r",
				"-z",
				previous,
				sha,
			]).split("\0");
			if (changes.pop() !== "" || !changes.length || changes.length % 2 !== 0)
				return "Unreadable changed paths";
			for (let i = 0; i < changes.length; i += 2) {
				const path = changes[i + 1]!;
				if (
					!/^:(?:100644|000000) (?:100644|000000) [a-f0-9]+ [a-f0-9]+ [AMD]$/.test(
						changes[i]!,
					)
				)
					return "A changed entry is not an ordinary non-executable file";
				if (path === policyPath) return "Publication policy changed";
				const reason = reviewReason(path);
				if (reason) return `${reason}: ${JSON.stringify(path)}`;
			}
			parent = sha;
		}
		return parent === head
			? undefined
			: "The candidate history could not be verified";
	} catch {
		return "The trusted policy or candidate history could not be read";
	}
}
