import { Question } from "@phosphor-icons/react";
import type { ChatQuestion } from "@tedix/api-contract/schemas/work-attempt-steps";
import { useEffect, useRef } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Kbd } from "@/components/kumo/kbd";
import { Text } from "@/components/kumo/text";
import { ChatCard } from "@/components/workspace-chat-card";
import { hasOpenShortcutOverlay } from "@/lib/keyboard";

/** The answers an agent offers, for a coding run and a chat reply alike. */
export function QuestionChoices({
	question: { choices = [], recommended },
	disabled = false,
	onAnswer,
}: {
	question: Partial<ChatQuestion>;
	disabled?: boolean;
	onAnswer: (choice: string) => void;
}) {
	return (
		<div role="group" aria-label="Answers" className="grid gap-2">
			{choices.map((choice) => (
				<Button
					key={choice}
					type="button"
					variant="outline"
					disabled={disabled}
					// A choice can be a sentence: it wraps, also on a phone.
					className="h-auto min-h-9 w-full justify-start whitespace-normal py-2 text-left [overflow-wrap:anywhere]"
					onClick={() => onAnswer(choice)}
				>
					<span className="min-w-0 flex-1">{choice}</span>
					{choice === recommended ? (
						<Badge variant="outline">Recommended</Badge>
					) : null}
				</Button>
			))}
		</div>
	);
}

/** An answered question in a reply, or an open one for a reader. */
export function ChatQuestionCard({
	question,
	answered,
}: {
	question: ChatQuestion;
	/** The chat went on; the answer is the message below. */
	answered: boolean;
}) {
	return (
		<ChatCard
			data-testid="workspace-chat-question"
			icon={<Question />}
			title={question.text}
		>
			{answered ? (
				<Text role="caption" tone="secondary">
					{question.choices.join(" · ")}
				</Text>
			) : (
				<QuestionChoices question={question} disabled onAnswer={() => {}} />
			)}
		</ChatCard>
	);
}

/**
 * The open question, above the message box. A row or Option and its number
 * sends that answer; typing a message answers in the person's own words.
 */
export function ComposerQuestion({
	question,
	onAnswer,
}: {
	question: ChatQuestion;
	/** `null` while a reply runs or a message is on its way. */
	onAnswer: ((choice: string) => void) | null;
}) {
	const section = useRef<HTMLElement>(null);
	useEffect(() => {
		if (!onAnswer) return;
		const pick = (event: KeyboardEvent) => {
			if (
				!event.altKey ||
				event.metaKey ||
				event.ctrlKey ||
				event.shiftKey ||
				event.defaultPrevented ||
				event.repeat ||
				hasOpenShortcutOverlay()
			)
				return;
			// With two chats open, the keys answer the one being typed in.
			const box = section.current?.closest('[data-slot="chat-message-box"]');
			const boxes = Array.from(
				document.querySelectorAll('[data-slot="chat-message-box"]'),
			).filter((element) => element.getClientRects().length > 0);
			if (boxes.length > 1 && !box?.contains(event.target as Node)) return;
			const choice =
				question.choices[Number(/^Digit([1-9])$/.exec(event.code)?.[1]) - 1];
			if (!choice) return;
			event.preventDefault();
			onAnswer(choice);
		};
		window.addEventListener("keydown", pick);
		return () => window.removeEventListener("keydown", pick);
	}, [question, onAnswer]);
	return (
		<section
			ref={section}
			data-testid="workspace-chat-question"
			aria-label="Question from the agent"
			className="grid gap-1 border-kumo-line border-b px-1 pb-2"
		>
			<Text as="strong" role="label" className="px-2 [overflow-wrap:anywhere]">
				{question.text}
			</Text>
			<div role="group" aria-label="Answers" className="grid">
				{question.choices.map((choice, index) => (
					<Button
						key={choice}
						type="button"
						variant="ghost"
						disabled={!onAnswer}
						className="h-auto min-h-8 w-full items-start justify-start gap-2 whitespace-normal px-2 py-1.5 text-left font-normal"
						onClick={() => onAnswer?.(choice)}
					>
						<span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
							{choice}
						</span>
						{choice === question.recommended ? (
							<Badge variant="outline">Recommended</Badge>
						) : null}
						{index < 9 ? <Kbd>{`⌥${index + 1}`}</Kbd> : null}
					</Button>
				))}
			</div>
		</section>
	);
}
