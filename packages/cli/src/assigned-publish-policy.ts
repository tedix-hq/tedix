import * as z from "zod";
import { gitOutput, isCommitObjectId } from "./lane-git";

const policyPath = "scripts/dev/assigned-publish-policy.json";
const paths = z.array(z.string().min(1)).nonempty();
/**
 * Which changes need a review before they are published. Everything else is
 * published first and checked after.
 *
 * Judge an area by where a rule is enforced, not by what a screen offers: a
 * button cannot give anyone more rights than the server allows. `review` names
 * the code that decides or carries out something sensitive, by `paths` or by
 * `serverNames`, the file and folder names it has in `serverSource`. It wins
 * over `everyday`, which lists the apps and packages we have today, so a new
 * area needs a review until someone adds it. A `.test.ts` file changes nothing
 * people can do, so only an area with `tests` holds it back.
 */
const policySchema = z.strictObject({
	version: z.literal(3),
	serverSource: z.string().min(1),
	review: z
		.array(
			z
				.strictObject({
					reason: z.string().min(1),
					tests: z.literal(true).optional(),
					paths: paths.optional(),
					serverNames: z
						.array(z.string().regex(/^[a-z0-9]+(?:[/-][a-z0-9]+)*$/))
						.nonempty()
						.optional(),
				})
				.refine((area) => area.paths || area.serverNames),
		)
		.nonempty(),
	everyday: z
		.array(z.strictObject({ reason: z.string().min(1), paths }))
		.nonempty(),
});

/** Why a path needs a review, or undefined for an everyday one. */
function pathJudge(policy: z.infer<typeof policySchema>) {
	const review = policy.review.map((area) => ({
		...area,
		patterns: [
			...(area.paths ?? []),
			...(area.serverNames
				? [
						`${policy.serverSource}(?:.*[/-])?(?:${area.serverNames.join("|")})[/.-]`,
					]
				: []),
		].map((pattern) => new RegExp(pattern, "i")),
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
export async function assignedPublishReviewReason(input: {
	repo: string;
	base: string;
	head: string;
	risk: unknown;
	workItemId: string;
	session: string;
}): Promise<string | undefined> {
	const { repo, base, head, risk, workItemId, session } = input;
	if (risk !== "low" && risk !== "medium")
		return "High, critical or unknown Work risk";
	if (!workItemId || !session) return "Missing Work or session identity";
	if (!isCommitObjectId(base) || !isCommitObjectId(head) || base === head)
		return "No exact candidate range";
	const git = (args: string[]) =>
		gitOutput(repo, ["--no-replace-objects", ...args]);
	try {
		if ((await git(["rev-parse", "refs/remotes/origin/main"])) !== base)
			return "The base is no longer origin/main";
		const reviewReason = pathJudge(
			policySchema.parse(
				JSON.parse(await git(["show", `${base}:${policyPath}`])),
			),
		);
		const history = await git([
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
				const value = await git([
					"show",
					"-s",
					`--format=%(trailers:key=${name},valueonly,unfold)`,
					sha,
				]);
				if (value !== expected)
					return `A commit does not have this Attempt's ${name} trailer`;
			}
			const changes = (
				await git([
					"diff-tree",
					"--no-ext-diff",
					"--no-renames",
					"--no-commit-id",
					"--raw",
					"-r",
					"-z",
					previous,
					sha,
				])
			).split("\0");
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
