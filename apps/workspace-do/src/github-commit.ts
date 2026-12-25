import { toolAlwaysAsks } from "./approval-modes";
import { CallNotApplied } from "./call-failure";
import type { workspaceTedi } from "./tedi";

const commitLink =
	/^(?:https:\/\/)?github\.com\/([a-z0-9-]{1,39})\/([\w.-]{1,100})\/commit\/([a-f0-9]{7,40})\/?(?:[?#][^\s]*)?$/i;
const accessHelp =
	"Use a private chat and ask the organization admin to check this tedi’s GitHub connection and repository Contents read access.";

export async function readGithubCommit(
	tedi: ReturnType<typeof workspaceTedi>,
	url: string,
) {
	const match = typeof url === "string" && commitLink.exec(url.trim());
	if (!match || match[2] === "." || match[2] === "..")
		throw new CallNotApplied(
			"Use a GitHub commit link like https://github.com/owner/repo/commit/SHA.",
		);
	const [, owner, repo, sha] = match;
	const { tools, refusal } = await tedi.list({ query: "github get_commit" });
	const matches = tools.filter(
		({ tool }) =>
			/^github(?:_\w+)?\.get_commit$/i.test(tool) && !toolAlwaysAsks(tool),
	);
	if (refusal || !matches.length)
		throw new CallNotApplied(
			`${refusal ?? "No GitHub commit reader is available."} ${accessHelp}`,
		);
	if (matches.length > 1)
		throw new CallNotApplied(
			"Several GitHub connections are available. Ask which organization connection to use.",
		);
	const { tool } = matches[0]!;
	const info = await tedi.describe({ tool });
	if (!info.readOnly || info.destructive)
		throw new CallNotApplied(
			`I couldn't verify a read-only GitHub tool. ${accessHelp}`,
		);

	const request = {
		tool,
		args: { owner, repo, sha, detail: "stats", perPage: 30 },
	};
	for (let attempt = 0; ; attempt++) {
		try {
			const reply = await tedi.call(request);
			if (reply.status === "browserApprovalRequired")
				throw new CallNotApplied(
					"Unexpected browser request for a GitHub commit.",
				);
			return reply;
		} catch (error) {
			const message = error instanceof Error ? error.message : "";
			if (
				error instanceof CallNotApplied ||
				/403|401|denied|forbidden|unauthorized/i.test(message)
			)
				throw new CallNotApplied(
					`GitHub access refused for ${owner}/${repo}. ${accessHelp}`,
				);
			if (/404|not found/i.test(message))
				throw new CallNotApplied(
					`Check the repository and revision ${sha}. GitHub can also hide private repositories. ${accessHelp}`,
				);
			// The gateway explicitly confirms that the tool never started.
			if (
				!attempt &&
				/gateway_pre_tool_deadline|gateway could not prepare this call in time/i.test(
					message,
				)
			)
				continue;
			throw new CallNotApplied(
				`The GitHub read failed for ${owner}/${repo}@${sha}. Retry the link shortly. If it persists, check the tedi’s GitHub connection.`,
			);
		}
	}
}
