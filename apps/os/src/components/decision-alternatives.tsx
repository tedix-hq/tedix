import { useQuery } from "@tanstack/react-query";
import { osQuery } from "@/lib/os-query-options";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { formatNumber } from "@/lib/format";
import { decisionText } from "@/shared/os-copy-decisions";

const REASON: Record<string, string> = {
	shown: "Shown",
	shown_later: "Shown later",
	filtered: "Filtered out",
	ranked_lower: "Ranked lower",
	batched: "Batched",
};

/** The other cards the deck could have shown when this one was chosen. */
export function DecisionAlternatives({ cardId }: { cardId: string }) {
	const proof = useQuery({
		...osQuery.learningFeedback.getInstrumentation.queryOptions({
			input: { cardId, limit: 1 },
		}),
		staleTime: 30000,
	});
	// Retrying a failed first load resets the query status to pending.
	if (proof.isError || (proof.isPending && proof.isFetched))
		return (
			<div className="flex flex-wrap items-center gap-2">
				<Text>{decisionText("Alternatives could not be loaded.")}</Text>
				<Button
					type="button"
					size="xs"
					variant="outline"
					disabled={proof.isFetching}
					onClick={() => void proof.refetch()}
				>
					{decisionText("Try again")}
				</Button>
			</div>
		);
	if (!proof.data) return null;
	const others = (proof.data.exposures[0]?.context.candidates ?? []).filter(
		(candidate) => candidate.cardId !== cardId,
	);
	return (
		<div className="grid min-w-0 gap-1" data-decision-alternatives>
			<Text>
				<strong>{decisionText("Chosen over:")}</strong>
			</Text>
			{others.length ? (
				<ul className="m-0 grid gap-1 pl-4">
					{others.map((candidate) => (
						<li key={candidate.cardId}>
							<Text>
								{candidate.cardId} ·{" "}
								{decisionText(REASON[candidate.reason] ?? candidate.reason)}
								{candidate.score !== null &&
									` · ${formatNumber(candidate.score, { maximumFractionDigits: 2 })}`}
							</Text>
						</li>
					))}
				</ul>
			) : (
				<Text>{decisionText("No alternatives were recorded.")}</Text>
			)}
		</div>
	);
}
