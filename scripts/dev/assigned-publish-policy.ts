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
 * button cannot give anyone more rights than the server allows. `review` names
 * the sensitive areas and wins over `everyday`, which lists the apps and
 * packages we have today, so a new area needs a review until someone adds it.
 * A `.test.ts` file changes nothing people can do, so only an area with
 * `tests` holds it back.
 *
 * A path does not show whether server code decides who may see or change
 * something: memory-search-filter.ts and workspace-do-wiring.ts do, and look
 * ordinary. So a file in `server.source` also needs a review when its path, or
 * its text before or after the change, has one of the `server.review` words.
 * Comments count, because they often say who has to check first.
 */
type Area = { reason: string; paths: string[]; tests?: true };
type Policy = {
	version: 5;
	review: Area[];
	server: { source: string; review: { reason: string; words: string[] }[] };
	everyday: Area[];
};

/** Throws on anything but the exact form, so an unreadable list means review. */
function parsePolicy(text: string): Policy {
	const policy = JSON.parse(text) as Policy;
	const exact = (value: object, keys: string[]) =>
		Object.keys(value).every((key) => keys.includes(key));
	const areas = (
		value: unknown,
		keys: string[],
		list: "paths" | "words" = "paths",
	) =>
		Array.isArray(value) &&
		value.length > 0 &&
		value.every(
			(area: Area & { words?: string[] }) =>
				exact(area, keys) &&
				typeof area.reason === "string" &&
				area.reason !== "" &&
				(area.tests === undefined || area.tests === true) &&
				Array.isArray(area[list]) &&
				area[list].length > 0 &&
				area[list].every((item) => typeof item === "string" && item !== ""),
		);
	if (
		policy.version !== 5 ||
		!exact(policy, ["version", "review", "server", "everyday"]) ||
		!areas(policy.review, ["reason", "tests", "paths"]) ||
		!exact(policy.server, ["source", "review"]) ||
		typeof policy.server.source !== "string" ||
		policy.server.source === "" ||
		!areas(policy.server.review, ["reason", "words"], "words") ||
		!areas(policy.everyday, ["reason", "paths"])
	)
		throw new Error("The rule list has an unknown form");
	return policy;
}

/**
 * Why a changed file needs a review, or undefined for an everyday one. `texts`
 * reads the file before and after the change.
 */
function pathJudge(policy: Policy) {
	const review = policy.review.map((area) => ({
		...area,
		patterns: area.paths.map((pattern) => new RegExp(pattern, "i")),
	}));
	const everyday = policy.everyday.flatMap((area) =>
		area.paths.map((pattern) => new RegExp(pattern)),
	);
	const serverSource = new RegExp(policy.server.source);
	const serverWords = policy.server.review.map(({ reason, words }) => ({
		reason,
		pattern: new RegExp(words.join("|")),
	}));
	return (path: string, texts: () => string[]) => {
		const isTest = /\.test\.tsx?$/.test(path);
		const area = review.find(
			({ tests, patterns }) =>
				(tests || !isTest) && patterns.some((pattern) => pattern.test(path)),
		);
		if (area) return area.reason;
		if (!everyday.some((pattern) => pattern.test(path)))
			return "Not in an everyday area";
		if (isTest || !serverSource.test(path)) return undefined;
		const searched = [path, ...texts()];
		return serverWords.find(({ pattern }) =>
			searched.some((text) => pattern.test(text)),
		)?.reason;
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
				const entry =
					/^:(?:100644|000000) (?:100644|000000) ([a-f0-9]+) ([a-f0-9]+) [AMD]$/.exec(
						changes[i]!,
					);
				if (!entry)
					return "A changed entry is not an ordinary non-executable file";
				if (path === policyPath) return "Publication policy changed";
				const versions = entry.slice(1).filter((id) => !/^0+$/.test(id));
				const reason = reviewReason(path, () =>
					versions.map((id) => git(["cat-file", "blob", id])),
				);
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
