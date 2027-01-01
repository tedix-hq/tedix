import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { LoadError } from "@/components/kumo/alert";
import { useCallback, useEffect, useRef, useState } from "react";
import type { OsReviewFeedback } from "@tedix/api-contract/schemas/os-share-reviews";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Text } from "@/components/kumo/text";
import { useOsFormattingPreferences } from "@/lib/format";
import { orpcErrorCode } from "@/lib/orpc-error";
import { absoluteTime, relativeTime } from "@/lib/time";

type Round = { id: string; title: string; createdAt: string };

const DECISION_LABEL: Record<OsReviewFeedback["decision"], string> = {
	ready: "Ready",
	edit: "Edit",
	skip: "Skip",
	needs_checking: "Needs checking",
};

/**
 * Answers people gave on this link's review rounds. Renders nothing until a
 * round exists, so an owner who never sent one sees no empty state. Any other
 * failure shows an error with Retry instead of hiding the section.
 */
export function ReviewFeedbackSummary({ shareId }: { shareId: string }) {
	return <ReviewFeedbackForShare key={shareId} shareId={shareId} />;
}

function ReviewFeedbackForShare({ shareId }: { shareId: string }) {
	useOsFormattingPreferences();
	const [titles, setTitles] = useState<Record<string, string>>({});
	const [rows, setRows] = useState<OsReviewFeedback[] | null>(null);
	const [rounds, setRounds] = useState<Round[]>([]);
	const [roundId, setRoundId] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<{
		error: unknown;
		batchId?: string;
	} | null>(null);
	const latestRequest = useRef(0);
	const load = useCallback(
		async (batchId?: string) => {
			const request = ++latestRequest.current;
			setBusy(true);
			try {
				const { osApi } = await import("@/lib/api");
				const result = await osApi.osShares.reviews.listFeedback({
					shareId,
					...(batchId ? { batchId } : {}),
				});
				if (request !== latestRequest.current) return;
				setFailure(null);
				setRows(result.feedback);
				setRounds(result.rounds);
				setRoundId(result.batch.id);
				setTitles(
					Object.fromEntries(
						result.batch.cards.map((card) => [card.id, card.title]),
					),
				);
			} catch (error) {
				if (request !== latestRequest.current) return;
				// The current round is NOT_FOUND only when the link has none yet.
				if (!batchId && orpcErrorCode(error) === "NOT_FOUND") {
					setFailure(null);
					setRows(null);
				} else {
					setFailure({ error, batchId });
				}
			} finally {
				if (request === latestRequest.current) setBusy(false);
			}
		},
		[shareId],
	);
	useEffect(() => {
		void load();
		return () => {
			latestRequest.current++;
		};
	}, [load]);
	if (failure)
		return (
			<LoadError
				title="Answers so far couldn't be loaded"
				error={failure.error}
				onRetry={() => void load(failure.batchId)}
				retrying={busy}
				data-review-feedback
			/>
		);
	if (rows === null) return null;
	return (
		<div className="grid gap-2" data-review-feedback>
			<div className="flex flex-wrap items-center justify-between gap-2">
				<Text as="span" role="section" weight="medium">
					Answers so far
				</Text>
				{rounds.length > 1 && (
					<fieldset disabled={busy} className="m-0 min-w-0 border-0 p-0">
						<SegmentedControl
							ariaLabel="Review rounds"
							compact
							value={roundId ?? ""}
							onValueChange={(id) => {
								if (!busy) void load(id);
							}}
							options={rounds.map((round, index) => ({
								value: round.id,
								label: (
									<span title={round.title}>
										{index === 0 ? "Latest" : relativeTime(round.createdAt)}
									</span>
								),
							}))}
						/>
					</fieldset>
				)}
			</div>
			{rows.length === 0 ? (
				<p role="status" className="m-0 text-kumo-subtle type-tedix-caption">
					No answers yet.
				</p>
			) : (
				rows.map((row) => (
					<Collapsible
						key={`${row.cardId}:${row.reviewerId}`}
						className="type-tedix-body"
					>
						<CollapsibleDefaultTrigger>
							{titles[row.cardId]} ·{" "}
							{row.reviewerId.startsWith("guest:")
								? "Guest comment"
								: DECISION_LABEL[row.decision]}{" "}
							· {absoluteTime(row.updatedAt)}
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent keepMounted>
							<p className="whitespace-pre-wrap">{row.reason}</p>
							<p className="whitespace-pre-wrap">{row.editedReply}</p>
							{!row.reviewerId.startsWith("guest:") && (
								<small className="text-kumo-subtle">
									Reviewer ID: {row.reviewerId}
								</small>
							)}
						</CollapsibleDefaultContent>
					</Collapsible>
				))
			)}
		</div>
	);
}
