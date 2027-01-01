import { useId, useState } from "react";
import type { DecisionCardFeedback } from "./decision-card-types";
import { Button } from "./kumo/button";
import { Textarea } from "./kumo/textarea";
import { WorkReadFailure } from "./work-surface-primitives";

export function RecommendationReviewAnswer({
	pending,
	error,
	onDecision,
}: {
	pending: boolean;
	error?: Error | null;
	onDecision: (feedback: DecisionCardFeedback) => Promise<unknown>;
}) {
	const reasonId = useId();
	const [reason, setReason] = useState("");
	return (
		<div className="grid min-w-0 gap-2">
			<label htmlFor={reasonId}>Reason for your decision</label>
			<Textarea
				id={reasonId}
				rows={3}
				maxLength={2000}
				required
				value={reason}
				onChange={(event) => setReason(event.target.value)}
				disabled={pending}
			/>
			<div className="flex flex-wrap gap-2">
				{(["yes", "no"] as const).map((answer) => (
					<Button
						key={answer}
						variant="outline"
						disabled={pending || !reason.trim()}
						onClick={() => {
							void onDecision({
								action: answer,
								signal: answer === "yes" ? "answer" : "rejected",
								body: reason.trim(),
							}).catch(() => {});
						}}
					>
						{answer === "yes" ? "Save Yes" : "Save No"}
					</Button>
				))}
			</div>
			{error && (
				<WorkReadFailure title="Decision could not be saved" error={error} />
			)}
		</div>
	);
}
