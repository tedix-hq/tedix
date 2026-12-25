import * as z from "zod";
import { gitOutput, isCommitObjectId } from "./lane-git";

const policyPath = "scripts/dev/assigned-publish-policy.json";
const rule = z.strictObject({ pattern: z.string().min(1), reason: z.string() });
/**
 * `everyday` names the only areas that may skip review; every other path needs
 * one. Name only code that reads and shows things, never a whole screen family:
 * a word list cannot find every way to spell a sensitive action. In those areas,
 * a path that matches `review`, or a file whose old or new text matches
 * `reviewContent` or imports a module that matches `review`, still needs one.
 * Prose is judged by path only.
 */
const policySchema = z.strictObject({
	version: z.literal(2),
	review: z.array(rule).nonempty(),
	reviewContent: z.array(rule).nonempty(),
	everyday: z
		.array(rule.extend({ prose: z.literal(true).optional() }))
		.nonempty(),
});
const compile = <T extends z.infer<typeof rule>>(rules: T[], flags?: string) =>
	rules.map((entry) => ({ ...entry, regex: new RegExp(entry.pattern, flags) }));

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
		const review = compile(policy.review, "i");
		const reviewContent = compile(policy.reviewContent, "i");
		const everyday = compile(policy.everyday);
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
				const entry =
					/^:(?:100644|000000) (?:100644|000000) ([a-f0-9]+) ([a-f0-9]+) [AMD]$/.exec(
						changes[i]!,
					);
				if (!entry)
					return "A changed entry is not an ordinary non-executable file";
				if (path === policyPath) return "Publication policy changed";
				const sensitive = review.find((rule) => rule.regex.test(path));
				if (sensitive) return `${sensitive.reason}: ${JSON.stringify(path)}`;
				const area = everyday.find((rule) => rule.regex.test(path));
				if (!area) return `Not in an everyday area: ${JSON.stringify(path)}`;
				if (area.prose) continue;
				for (const blob of entry.slice(1)) {
					if (/^0+$/.test(blob)) continue;
					const text = await git(["cat-file", "blob", blob]);
					const imports = [
						...text.matchAll(
							/\b(?:from|import|mock)\s*\(?\s*["'](?:(?:\.{1,2}|@)\/)*([^"']+)["']/g,
						),
					].map((match) => match[1]!);
					const found =
						reviewContent.find((rule) => rule.regex.test(text)) ??
						review.find((rule) =>
							imports.some((name) => rule.regex.test(name)),
						);
					if (found) return `${found.reason}: ${JSON.stringify(path)}`;
				}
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
