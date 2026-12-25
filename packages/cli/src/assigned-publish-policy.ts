import * as z from "zod";
import { gitOutput, isCommitObjectId } from "./lane-git";

const policyPath = "scripts/dev/assigned-publish-policy.json";
const paths = z.array(z.string().min(1)).nonempty();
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
const policySchema = z.strictObject({
	version: z.literal(4),
	review: z
		.array(
			z.strictObject({
				reason: z.string().min(1),
				tests: z.literal(true).optional(),
				paths,
			}),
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
