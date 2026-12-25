import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { workHref } from "@/lib/work-home-search";
import { decisionText } from "@/shared/os-copy-decisions";
import type { DecisionDeck } from "./use-decision-deck";

/**
 * Proposals nobody can decide yet because details are missing, as one closed
 * group under the card. They never take a place among the decisions.
 */
export function DeckMissingDetails({
	rows,
}: {
	rows: DecisionDeck["detailsOnly"];
}) {
	const proposals = [
		...new Map(
			rows
				.flatMap((row) => row.missingDetails ?? [])
				.map((proposal) => [proposal.id, proposal]),
		).values(),
	];
	if (!proposals.length) return null;
	return (
		<Collapsible className="fd-disclosure" data-deck-missing-details>
			<CollapsibleDefaultTrigger>
				{proposals.length === 1
					? decisionText("1 proposal is missing details")
					: decisionText("{count} proposals are missing details").replace(
							"{count}",
							String(proposals.length),
						)}
			</CollapsibleDefaultTrigger>
			<CollapsibleDefaultContent className="grid gap-3">
				<Text tone="secondary">
					{decisionText(
						"There is nothing to decide until the details are filled in, so these are not counted above.",
					)}
				</Text>
				<ul className="grid gap-2">
					{proposals.map(({ id, title, missing }) => (
						<li key={id} className="min-w-0">
							<Link variant="record" href={`/work/items/${id}`}>
								{title}
							</Link>
							<Text as="p" role="caption" tone="secondary">
								{decisionText("Missing:")} {missing}
							</Text>
						</li>
					))}
				</ul>
				<Link href={workHref({ tab: "needs-you", type: "proposed" })}>
					{decisionText("Review proposed work")}
				</Link>
			</CollapsibleDefaultContent>
		</Collapsible>
	);
}
