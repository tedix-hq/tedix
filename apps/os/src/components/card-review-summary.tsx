import type {
	DecisionDeckConfig,
	DeckRoutingPolicy,
} from "@tedix/api-contract/schemas/os-decision-deck";
import type { CardReviewSource } from "@tedix/api-contract/schemas/os-card-review";
import type {
	MissingColumns,
	ReviewCard,
} from "@tedix/api-contract/utils/card-review-sheet";
import { FactoryAgentHandoff } from "@/components/factory-agent-handoff";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Progress } from "@/components/kumo/progress";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { decisionText } from "@/shared/os-copy-decisions";

/**
 * What sits above the open card: the channel filter, queue progress, the
 * factory handoff, quiet updates and sheets that do not match the settings.
 */
export function CardReviewSummary({
	sources,
	routing,
	classPolicies,
	channels,
	activeChannel,
	onChannel,
	hasCards,
	waiting,
	decidedCount,
	inChannel,
	quiet,
	missing,
	browsing,
	onBrowse,
}: {
	sources: CardReviewSource[];
	routing?: DeckRoutingPolicy;
	classPolicies?: DecisionDeckConfig["classPolicies"];
	channels: string[];
	activeChannel: string | null;
	onChannel: (channel: string | null) => void;
	hasCards: boolean;
	waiting: number;
	decidedCount: number;
	/** The cards in the chosen channel, open or decided. */
	inChannel: ReviewCard[];
	quiet: (card: ReviewCard) => boolean;
	missing: MissingColumns[];
	browsing: boolean;
	onBrowse: () => void;
}) {
	const progressLabel = `${waiting} ${decisionText("waiting")} · ${decidedCount} ${decisionText("decided")} · ${inChannel.length} ${decisionText("total")}`;
	return (
		<>
			<header className="flex flex-wrap items-center justify-between gap-2">
				{channels.length > 1 ? (
					<SegmentedControl
						ariaLabel={decisionText("Show cards from")}
						compact
						value={activeChannel ?? ""}
						options={[
							{ value: "", label: decisionText("All") },
							...channels.map((value) => ({
								value,
								label: value,
							})),
						]}
						onValueChange={(value) => onChannel(value || null)}
					/>
				) : (
					<Text as="span" role="label" tone="secondary">
						{channels[0] ?? sources.map((s) => s.label).join(" · ")}
					</Text>
				)}
				{hasCards && (
					<Button
						size="sm"
						variant="ghost"
						aria-label={`${decisionText("See every open card")}: ${progressLabel}`}
						aria-pressed={browsing}
						data-card-review-progress
						onClick={onBrowse}
					>
						{progressLabel}
					</Button>
				)}
			</header>
			<FactoryAgentHandoff
				sources={sources}
				routing={routing}
				policies={classPolicies}
			/>
			{inChannel.some((card) => quiet(card)) && (
				<section aria-label="Updates" className="flex flex-col gap-2">
					{inChannel
						.filter((card) => quiet(card))
						.map((card) => (
							<Text key={card.key} as="p" role="caption" tone="secondary">
								Update: {card.why || card.sourceText}
							</Text>
						))}
				</section>
			)}
			{inChannel.length > 0 && (
				<Progress
					aria-label="Cards reviewed"
					value={Math.round((decidedCount / inChannel.length) * 100)}
				/>
			)}

			{missing.length > 0 && (
				<Alert variant="warning">
					<AlertTitle>Some sheets do not match the app settings</AlertTitle>
					<AlertDescription>
						{missing
							.map((m) => `${m.sheetTitle}: no ${m.missing.join(", ")} column`)
							.join(". ")}
					</AlertDescription>
				</Alert>
			)}
		</>
	);
}
