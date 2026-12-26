import { assignedGit, PublishTimeout, PUSH_HOLD_MS } from "./push-timeout";
import { detachedGitEnv } from "../oss/git-env";

// The push queue runs this from a copy of origin/main's scripts, where no
// packages are installed. Import only Node modules and other scripts.
const policyPath = "scripts/dev/assigned-publish-policy.json";
/**
 * Which changes need a review before they are published. The few everyday ones
 * are published first and checked after.
 *
 * When in doubt, a different agent reviews the change first. `everyday` names
 * what may skip that, with the reason, and `review` names the exceptions inside
 * those areas and wins. Anything in neither list needs a review: all server,
 * database and shared package code, configuration, scripts and new areas.
 *
 * Only the path counts, never the text of a file. Add a server or database
 * file, or an Astro part of a website theme, to `everyday` only by its exact
 * name, after reading all of it: it may write text, draw what it is given or
 * count rows, but load nothing else and decide nothing about who may see or do
 * what.
 */
type Area = { reason: string; paths: string[] };
type Policy = { version: 7; review: Area[]; everyday: Area[] };

/** Throws on anything but the exact form, so an unreadable list means review. */
function parsePolicy(text: string): Policy {
	const policy = JSON.parse(text) as Policy;
	const exact = (value: object, keys: string[]) =>
		Object.keys(value).every((key) => keys.includes(key));
	const filled = (value: unknown) => typeof value === "string" && value !== "";
	const areas = (value: unknown) =>
		Array.isArray(value) &&
		value.length > 0 &&
		value.every(
			(area: Area) =>
				exact(area, ["reason", "paths"]) &&
				filled(area.reason) &&
				Array.isArray(area.paths) &&
				area.paths.length > 0 &&
				area.paths.every(filled),
		);
	if (
		policy.version !== 7 ||
		!exact(policy, ["version", "review", "everyday"]) ||
		!areas(policy.review) ||
		!areas(policy.everyday)
	)
		throw new Error("The list has an unknown form");
	return policy;
}

/** Why a changed path needs a review, or undefined for an everyday one. */
function pathJudge(policy: Policy) {
	const review = policy.review.map(({ reason, paths }) => ({
		reason,
		pattern: new RegExp(paths.join("|"), "i"),
	}));
	const everyday = new RegExp(
		policy.everyday.flatMap(({ paths }) => paths).join("|"),
	);
	return (path: string) =>
		review.find(({ pattern }) => pattern.test(path))?.reason ??
		(everyday.test(path) ? undefined : "Not in an everyday area");
}

/** Read objects from the runner's source repository, never the candidate's files or index. */
export function assignedPublishReviewReason(input: {
	repo: string;
	base: string;
	head: string;
	risk: unknown;
	workItemId: string;
	session: string;
	deadline?: number;
}): string | undefined {
	const {
		repo,
		base,
		head,
		risk,
		workItemId,
		session,
		deadline = Date.now() + PUSH_HOLD_MS,
	} = input;
	if (risk !== "low" && risk !== "medium")
		return "High, critical or unknown Work risk";
	if (!workItemId || !session) return "Missing Work or session identity";
	if (![base, head].every((sha) => /^[0-9a-f]{40}$/.test(sha)) || base === head)
		return "No exact candidate range";
	const git = (args: string[]) => {
		const result = assignedGit(
			["--no-replace-objects", ...args],
			{
				cwd: repo,
				env: detachedGitEnv(),
				encoding: "utf8",
				maxBuffer: 16 * 1024 * 1024,
			},
			deadline,
			true,
		);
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
					!/^:(100644|000000) (100644|000000) [a-f0-9]+ [a-f0-9]+ [AMD]$/.test(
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
	} catch (error) {
		if (error instanceof PublishTimeout) throw error;
		return "The trusted policy or candidate history could not be read";
	}
}
