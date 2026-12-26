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
 * A path does not always show whether server code decides who may see or change
 * something: memory-search-filter.ts and workspace-do-wiring.ts do, and look
 * ordinary. A word anywhere in the file does not show it either: a comment that
 * mentions a viewer or a slide's "stripe" decides nothing. So a file in
 * `server.source` needs a review when the change's base or result enforces a
 * rule from `server.review`:
 * - `names`: the file is named after the rule.
 * - `imports`: it loads code from a module named after the rule.
 * - `calls`: it defines or calls a function named after the rule.
 * - `code`: it refuses, compares, filters or deletes.
 * Comments, prose and type-only imports never count, and neither does passing a
 * value on: `visibility: row.visibility` is everyday, `visibility === "org"` is not.
 */
type Area = { reason: string; paths: string[]; tests?: true };
const enforcement = ["names", "imports", "calls", "code"] as const;
type Rule = { reason: string } & Partial<
	Record<(typeof enforcement)[number], string[]>
>;
type Policy = {
	version: 6;
	review: Area[];
	server: { source: string; review: Rule[] };
	everyday: Area[];
};

/** Throws on anything but the exact form, so an unreadable list means review. */
function parsePolicy(text: string): Policy {
	const policy = JSON.parse(text) as Policy;
	const exact = (value: object, keys: string[]) =>
		Object.keys(value).every((key) => keys.includes(key));
	const patterns = (value: unknown) =>
		Array.isArray(value) &&
		value.length > 0 &&
		value.every((item) => typeof item === "string" && item !== "");
	const reasoned = (value: unknown, keys: string[]) =>
		Array.isArray(value) &&
		value.length > 0 &&
		value.every(
			(area: { reason?: unknown }) =>
				exact(area, ["reason", ...keys]) &&
				typeof area.reason === "string" &&
				area.reason !== "",
		);
	const areas = (value: Area[], keys: string[]) =>
		reasoned(value, keys) &&
		value.every(
			({ paths, tests }) =>
				patterns(paths) && (tests === undefined || tests === true),
		);
	if (
		policy.version !== 6 ||
		!exact(policy, ["version", "review", "server", "everyday"]) ||
		!areas(policy.review, ["tests", "paths"]) ||
		!exact(policy.server, ["source", "review"]) ||
		typeof policy.server.source !== "string" ||
		policy.server.source === "" ||
		!reasoned(policy.server.review, [...enforcement]) ||
		!policy.server.review.every(
			({ reason: _, ...rule }) =>
				Object.keys(rule).length > 0 && Object.values(rule).every(patterns),
		) ||
		!areas(policy.everyday, ["paths"])
	)
		throw new Error("The rule list has an unknown form");
	return policy;
}

/**
 * The part of a source file that can enforce something: without comments,
 * type-only imports and prose. Queries and templates with code in them stay.
 */
function enforcingCode(text: string) {
	return text
		.replace(
			/(?<=[(,=:[!&|?{;+]\s*|\breturn )\/(?![/*])(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/|"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\[^])*`|\/\*[^]*?\*\/|\/\/.*/g,
			(token) => {
				if (/^\/[/*]/.test(token)) return " ";
				if (
					/\b(DELETE|INSERT|JOIN|MATCH|SELECT|SET|UPDATE|WHERE)\b/.test(token)
				)
					return token;
				if (token.startsWith("`"))
					return token.replace(/(^`|\})[^{}]*?(\$\{|`$)/g, "$1$2");
				return /^["'].*\s/.test(token) ? '""' : token;
			},
		)
		.replace(/\b(import|export) type\b[^;"']*?\bfrom\s*["'][^"']*["']/g, " ")
		.replace(/(?<!await )\bimport\("[^"]*"\)\.[A-Z]/g, " ");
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
	const serverRules = policy.server.review.map((rule) => ({
		reason: rule.reason,
		names: rule.names && new RegExp(rule.names.join("|"), "i"),
		code: new RegExp(
			[
				...(rule.imports ?? []).map(
					(name) => `(from |import\\()"([^"]*[/-])?(${name})[^"/]*"`,
				),
				...(rule.calls ?? []).map(
					(name) => `\\b\\w*(${name})\\w*(<[^<>()]*>)?\\(`,
				),
				...(rule.code ?? []),
			].join("|") || "(?!)",
		),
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
		const name = path.replace(/^[^/]+\/[^/]+\/src\//, "");
		const versions = texts().map(enforcingCode);
		return serverRules.find(
			({ names, code }) =>
				names?.test(name) || versions.some((text) => code.test(text)),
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
