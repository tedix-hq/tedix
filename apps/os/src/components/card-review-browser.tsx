import { Empty } from "@/components/kumo/empty";
import { Text } from "@/components/kumo/text";
import { useState } from "react";
import { isOpen } from "@tedix/api-contract/utils/card-review";
import type { ReviewCard } from "@tedix/api-contract/utils/card-review-sheet";
import { Button } from "./kumo/button";
import type { CardReviewSource } from "@tedix/api-contract/schemas/os-card-review";
import { CardRescorePanel } from "./card-rescore-panel";

export function CardReviewBrowser({
	cards,
	sources,
	onBack,
}: {
	cards: readonly ReviewCard[];
	sources: readonly CardReviewSource[];
	onBack: () => void;
}) {
	const [selected, setSelected] = useState<string | null>(null);
	const [rescore, setRescore] = useState(false);
	const card = cards.find((item) => item.key === selected);
	if (rescore)
		return (
			<CardRescorePanel
				cards={cards}
				sources={sources}
				onBack={() => setRescore(false)}
			/>
		);
	return (
		<section
			aria-label="Inspect all cards"
			className="flex min-w-0 flex-col gap-3"
		>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<Text as="h3" role="section" weight="semibold" tone="strong">
					{card ? `Card #${card.number}` : "All cards · read only"}
				</Text>
				<Button
					size="sm"
					variant="ghost"
					onClick={card ? () => setSelected(null) : onBack}
				>
					{card ? "Back to all cards" : "Back to waiting"}
				</Button>
			</div>
			{!card && sources.some((source) => source.replay) && (
				<Button variant="outline" onClick={() => setRescore(true)}>
					Re-score cards…
				</Button>
			)}
			{card ? (
				<dl className="grid min-w-0 gap-2 whitespace-pre-wrap break-words">
					{Object.entries({
						Status: isOpen(card) ? "Open" : "Decided",
						Source: card.sourceText,
						Who: card.who,
						Why: card.why,
						Draft: card.draft,
						Useful: card.useful,
						Reason: card.reason,
						Done: card.done,
						Result: card.result,
					}).map(([label, value]) => (
						<div key={label}>
							<dt className="font-medium">{label}</dt>
							<dd>{value || "—"}</dd>
						</div>
					))}
				</dl>
			) : cards.length === 0 ? (
				<Empty appearance="quiet" title="No cards yet" />
			) : (
				cards.map((item) => (
					<Button
						key={item.key}
						type="button"
						variant="outline"
						multiline
						onClick={() => setSelected(item.key)}
						className="w-full min-w-0 flex-col items-stretch gap-1 p-4 text-left break-words whitespace-normal"
					>
						#{item.number} · {isOpen(item) ? "Open" : "Decided"} ·{" "}
						{item.sourceLabel} · {item.sheetTitle}
						<span>{item.action || item.why || item.sourceText}</span>
					</Button>
				))
			)}
		</section>
	);
}
