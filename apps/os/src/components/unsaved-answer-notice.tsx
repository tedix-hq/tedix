import { useEffect, useRef } from "react";
import type { DecisionCardView } from "@/components/decision-card-sections";
import { InlineMarkdown } from "@/components/decision-proposal-body";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { plainDecisionText } from "@/lib/plain-decision-text";
import { decisionText } from "@/shared/os-copy-decisions";

/** On the card: the answer was not saved, why, and one click to save it now. */
export function UnsavedAnswerNotice({ view }: { view: DecisionCardView }) {
	const { stale, error, busy, saving, submit, buttonLabel, kind, yesNo } = view;
	const notice = useRef<HTMLDivElement>(null);
	const at = view.refusedAt;
	useEffect(() => {
		if (!at) return;
		notice.current?.focus({ preventScroll: true });
		notice.current?.scrollIntoView?.({ block: "nearest" });
	}, [at]);
	if (!stale)
		return error ? (
			<div
				ref={notice}
				role="alert"
				tabIndex={-1}
				className="fd-unsaved text-kumo-danger"
			>
				{error}
			</div>
		) : null;
	const { action } = stale;
	// A typed answer stands right above; any other answer is named again here.
	const typed = kind === "question" && !yesNo && action?.intent !== "reject";
	const named =
		action &&
		(!typed
			? buttonLabel(action)
			: view.answer.trim()
				? ""
				: (stale.body ?? ""));
	return (
		<div
			ref={notice}
			role="alert"
			tabIndex={-1}
			className="fd-unsaved fd-stale grid gap-2"
		>
			<Text weight="semibold">
				{decisionText(
					"Your answer was not saved, because the task got a newer note after you were asked.",
				)}
			</Text>
			{stale.note && (
				<blockquote className="fd-stale-note">
					<InlineMarkdown text={plainDecisionText(stale.note)} />
				</blockquote>
			)}
			{error && <Text tone="error">{error}</Text>}
			{action ? (
				<Button
					className="h-auto min-h-11 w-fit max-w-full whitespace-normal"
					disabled={busy || action.disabled}
					onClick={() => void submit(action, stale.reason, true, stale.through)}
				>
					{saving
						? decisionText("Saving…")
						: `${decisionText("Save my answer")}${named && `: ${named}`}`}
				</Button>
			) : (
				<Text>{decisionText("Read the card again, then answer it.")}</Text>
			)}
		</div>
	);
}
