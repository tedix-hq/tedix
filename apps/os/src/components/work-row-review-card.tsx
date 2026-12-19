import { useState } from "react";
import type { RowReviewSpec } from "@tedix/api-contract/schemas/os-row-review";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Link } from "@/components/kumo/link";
import type {
	DecisionCardAction,
	DecisionCardFeedback,
} from "@/components/decision-card-types";
import { WorkDecisionCard } from "@/components/work-decision-card";
import { osApi } from "@/lib/api";
import { decisionText } from "@/shared/os-copy-decisions";

type RowAnswer = { verdict: "confirmed" | "corrected"; correction: string };

export function WorkRowReviewCard({
	requestId,
	requestVersion,
	spec,
	title,
	askedBy,
	disabled,
	onNext,
	onPrevious,
}: {
	requestId: string;
	requestVersion: number;
	spec: RowReviewSpec;
	title: string;
	askedBy: string;
	disabled?: boolean;
	onNext?: () => void;
	onPrevious?: () => void;
}) {
	const [answers, setAnswers] = useState<Record<number, RowAnswer>>({});
	const complete = spec.rows.every((row) => {
		const answer = answers[row.row];
		return (
			answer &&
			(answer.verdict === "confirmed" || answer.correction.trim().length > 0)
		);
	});
	const set = (row: number, answer: RowAnswer | null) =>
		setAnswers((current) => {
			const next = { ...current };
			if (answer) next[row] = answer;
			else delete next[row];
			return next;
		});
	const confirmAll = () =>
		setAnswers((current) => {
			const next = { ...current };
			for (const row of spec.rows)
				next[row.row] ??= { verdict: "confirmed", correction: "" };
			return next;
		});
	const actions: DecisionCardAction[] = [
		{
			id: "save",
			label: complete
				? decisionText(`Save ${spec.rows.length} answers`)
				: decisionText("Answer every row"),
			intent: "approve",
			disabled: !complete,
		},
	];
	const decide = async (feedback: DecisionCardFeedback) => {
		if (feedback.action === "save")
			return osApi.attention.decideDeckCard({
				decision: {
					kind: "row_review",
					requestId,
					expectedRequestVersion: requestVersion,
					verdicts: spec.rows.map((row) => {
						const answer = answers[row.row]!;
						return answer.verdict === "corrected"
							? {
									row: row.row,
									verdict: "corrected" as const,
									correction: answer.correction.trim(),
								}
							: { row: row.row, verdict: "confirmed" as const };
					}),
				},
			});
		return osApi.workInteractions.respond({
			requestId,
			expectedRequestVersion: requestVersion,
			responseKind: "answer",
			body: feedback.body,
			resolvesRequest: true,
			metadata: { cardAction: feedback.action, source: "os-decision-card" },
		});
	};
	return (
		<WorkDecisionCard
			kind="decision"
			title={title}
			askedBy={askedBy}
			content={
				<div className="grid gap-3">
					<Text tone="secondary">
						{decisionText(
							`Confirm each proposed row, or correct the ones that are wrong. The answers write back to "${spec.sheet.title}".`,
						)}
					</Text>
					{spec.rows.map((row, index) => {
						const answer = answers[row.row];
						const confirmed = answer?.verdict === "confirmed";
						const corrected = answer?.verdict === "corrected";
						return (
							<Surface
								key={row.row}
								className="grid gap-2 p-3"
								data-row-review-row={row.row}
							>
								<Text>
									<strong>
										{index + 1}. {row.label}
									</strong>
								</Text>
								<Text tone="secondary">{row.proposal}</Text>
								<div className="flex items-center gap-2">
									<Button
										variant={confirmed ? "default" : "outline"}
										size="sm"
										disabled={disabled}
										aria-pressed={confirmed}
										onClick={() =>
											set(
												row.row,
												confirmed
													? null
													: { verdict: "confirmed", correction: "" },
											)
										}
									>
										{decisionText("Confirm")}
									</Button>
									<Button
										variant={corrected ? "default" : "outline"}
										size="sm"
										disabled={disabled}
										aria-pressed={corrected}
										onClick={() =>
											set(
												row.row,
												corrected
													? null
													: { verdict: "corrected", correction: "" },
											)
										}
									>
										{decisionText("Correct")}
									</Button>
								</div>
								{corrected && (
									<Input
										aria-label={decisionText(
											`Correction for ${index + 1}. ${row.label}`,
										)}
										value={answer.correction}
										disabled={disabled}
										placeholder={decisionText("Type the correction")}
										onChange={(event) =>
											set(row.row, {
												verdict: "corrected",
												correction: event.target.value,
											})
										}
									/>
								)}
							</Surface>
						);
					})}
					<div className="flex items-center gap-3">
						<Button
							variant="ghost"
							size="sm"
							disabled={disabled}
							onClick={confirmAll}
						>
							{decisionText("Confirm all")}
						</Button>
						<Link href={`/outputs/${spec.sheet.outputId}`}>
							{decisionText("Open the sheet")}
						</Link>
					</div>
				</div>
			}
			actions={actions}
			allowEdits={false}
			disabled={disabled}
			onDecision={decide}
			onNext={onNext}
			onPrevious={onPrevious}
		/>
	);
}
