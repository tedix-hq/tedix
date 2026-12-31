import { germanCopy } from "@/shared/os-copy-de";
import type { DecisionCardView } from "@/components/decision-card-sections";
import { FeedDeckDisclosure } from "@/components/feed-deck-primitives";
import { WorkSourceProvenance } from "@/components/work-source-provenance";
import { Text } from "@/components/kumo/text";
import { decisionText } from "@/shared/os-copy-decisions";

export function DecisionAgentDetails({ view }: { view: DecisionCardView }) {
	const {
		saved,
		submittingActor,
		identifiers,
		body,
		agentDetails,
		title,
		askedBy,
		contributionSource,
		rail,
	} = view;
	return (
		<>
			{!saved &&
			(submittingActor || identifiers.length > 0 || body || agentDetails) ? (
				<FeedDeckDisclosure
					inline
					className="fd-agent-details"
					title={decisionText(
						germanCopy("Details for agents", "Details für Agenten"),
					)}
					onOpenChange={(open) => {
						if (open) rail?.openSection("details");
					}}
				>
					<div className="grid min-w-0 gap-3 [overflow-wrap:anywhere]">
						{submittingActor && (
							<WorkSourceProvenance
								actor={submittingActor}
								name={askedBy}
								source={contributionSource}
								details
							/>
						)}
						{identifiers.length > 0 && (
							<div className="fd-identifiers">
								{identifiers.map((id) => (
									<code key={id} className="fd-identifier" title={id}>
										{id}
									</code>
								))}
							</div>
						)}
						{(body || agentDetails) && (
							<Text
								role="caption"
								className="whitespace-pre-wrap break-all font-mono"
							>
								{[title, body, agentDetails]
									.filter(
										(part, index, parts): part is string =>
											Boolean(part) && parts.indexOf(part) === index,
									)
									.join("\n\n")}
							</Text>
						)}
					</div>
				</FeedDeckDisclosure>
			) : null}
		</>
	);
}
