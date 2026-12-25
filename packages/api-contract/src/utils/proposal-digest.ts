export const PROPOSAL_DIGEST_SCHEMA = "tedix.work-proposal-digest.v1";

const MISSING_DETAILS = "The proposal is missing ";

/** Why a proposal is held when nothing but its own details is in the way. */
export const missingDetailsReason = (missing: readonly string[]) =>
	`${MISSING_DETAILS}${missing.join(", ")}.`;

const INTRO =
	"Review these proposals and decide what should happen to each.\n\n";

/** The digest a person reads: one linked line per proposal, then why it is held. */
export function proposalDigestPrompt(
	proposals: readonly { id: string; title: string; reason: string }[],
) {
	const lines = proposals.map(
		({ id, title, reason }) =>
			`- [${
				title
					.replace(/[^\p{L}\p{N}\s.,:;!?'-]/gu, "")
					.replace(/\s+/gu, " ")
					.slice(0, 100) || "Open Work"
			}](/work/items/${id})\n  ${reason}`,
	);
	return `${INTRO}${lines.join("\n")}`;
}

/**
 * The proposals of a digest that asks for nothing but missing details, or null
 * when any of them needs a real decision (risk, duplicates, budget, fit).
 */
export function proposalsMissingDetails(request: {
	prompt: string;
	metadata?: Record<string, unknown> | null;
}): { id: string; title: string; missing: string }[] | null {
	if (request.metadata?.schema !== PROPOSAL_DIGEST_SCHEMA) return null;
	const lines = [
		...request.prompt.matchAll(
			/^- \[([^\]\n]+)\]\(\/work\/items\/([0-9a-f-]{36})\)\n {2}(.+)$/gm,
		),
	];
	const proposals = lines.flatMap(([, title, id, reason]) =>
		reason!.startsWith(MISSING_DETAILS)
			? [
					{
						id: id!,
						title: title!,
						missing: reason!.slice(MISSING_DETAILS.length).split(".")[0]!,
					},
				]
			: [],
	);
	return proposals.length && proposals.length === lines.length
		? proposals
		: null;
}
