import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { unsavedAnswerHref, useUnsavedAnswers } from "@/lib/unsaved-answers";
import { decisionText } from "@/shared/os-copy-decisions";

/** Above a list: the answers that were not saved and still wait. */
export function UnsavedAnswerList({
	shownId,
	isOpen,
	onOpen,
}: {
	/** The card on screen, which shows its own notice. */
	shownId?: string;
	/** False for a card that no longer waits for this person. */
	isOpen: (id: string) => boolean;
	/** Opens the card in place instead of on its own page. */
	onOpen?: (id: string) => void;
}) {
	const waiting = [...useUnsavedAnswers()].filter(
		([id]) => id !== shownId && isOpen(id),
	);
	if (!waiting.length) return null;
	return (
		<div
			role="status"
			className="mb-3 grid gap-2 rounded-xl bg-kumo-warning-tint p-3"
		>
			<Text weight="semibold">
				{decisionText("Your answer was not saved. Still waiting for you:")}
			</Text>
			<ul className="grid gap-1">
				{waiting.map(([id, { target }]) => (
					<li key={id}>
						<Link
							href={unsavedAnswerHref(id)}
							className="tap-target-y"
							onClick={(event) => {
								if (!onOpen || event.metaKey || event.ctrlKey) return;
								event.preventDefault();
								onOpen(id);
							}}
						>
							{target?.title}
						</Link>
					</li>
				))}
			</ul>
		</div>
	);
}
