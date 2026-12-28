import { Question } from "@phosphor-icons/react";
import type { ChatQuestion } from "@tedix/api-contract/schemas/work-attempt-steps";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { ChatCard } from "@/components/workspace-chat-card";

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

/** A question in a reply. The next message in the chat answers it. */
export function ChatQuestionCard({
	question,
	answered,
	onAnswer,
}: {
	question: ChatQuestion;
	/** The chat went on; the answer is the message below. */
	answered: boolean;
	/** `null` while nothing can be sent, or for a reader. */
	onAnswer: ((choice: string) => void) | null;
}) {
	return (
		<ChatCard
			data-testid="workspace-chat-question"
			icon={<Question />}
			title={question.text}
			attention={!answered}
		>
			{answered ? (
				<Text role="caption" tone="secondary">
					{question.choices.join(" · ")}
				</Text>
			) : (
				<>
					<QuestionChoices
						question={question}
						disabled={!onAnswer}
						onAnswer={(choice) => onAnswer?.(choice)}
					/>
					<Text role="caption" tone="secondary">
						Or write your own answer in the message box, with files if you like.
					</Text>
				</>
			)}
		</ChatCard>
	);
}
