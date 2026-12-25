import * as z from "zod";
import { gitOutput, isCommitObjectId } from "./lane-git";

const policyPath = "scripts/dev/assigned-publish-policy.json";
const policySchema = z.strictObject({
	version: z.literal(1),
	review: z
		.array(z.strictObject({ pattern: z.string(), reason: z.string() }))
		.nonempty(),
	everyday: z.array(z.string()).nonempty(),
});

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
		const policy = policySchema.parse(
			JSON.parse(await git(["show", `${base}:${policyPath}`])),
		);
		const review = policy.review.map(({ pattern, reason }) => ({
			pattern: new RegExp(pattern, "i"),
			reason,
		}));
		const everyday = policy.everyday.map((pattern) => new RegExp(pattern));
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
				const sensitive = review.find((rule) => rule.pattern.test(path));
				if (sensitive) return `${sensitive.reason}: ${JSON.stringify(path)}`;
				if (!everyday.some((pattern) => pattern.test(path)))
					return `Unclassified path: ${JSON.stringify(path)}`;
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
