import { useRouter } from "@tanstack/react-router";
import { useEffect, useRef } from "react";
import { osToastManager } from "@/components/kumo/toast";
import {
	unsavedAnswerHref,
	useUnseenUnsavedAnswers,
} from "@/lib/unsaved-answers";
import { decisionText } from "@/shared/os-copy-decisions";

/** Anywhere else in Tedix, a notice stays until the person opens or closes it. */
export function UnsavedAnswerToasts() {
	const router = useRouter();
	const unseen = useUnseenUnsavedAnswers();
	const shown = useRef(new Map<string, number>());
	useEffect(() => {
		// A card that was refused may still be on its way back into the deck.
		const timer = setTimeout(() => {
			for (const id of shown.current.keys())
				if (!unseen.has(id)) {
					osToastManager.close(`unsaved-answer:${id}`);
					shown.current.delete(id);
				}
			for (const [id, { at, target }] of unseen) {
				if (shown.current.get(id) === at) continue;
				shown.current.set(id, at);
				osToastManager.add({
					id: `unsaved-answer:${id}`,
					title: decisionText("Your answer was not saved"),
					description: target?.title,
					variant: "error",
					timeout: 0,
					actions: [
						{
							children: decisionText("Open the card"),
							onClick: () => router.history.push(unsavedAnswerHref(id)),
						},
					],
				});
			}
		}, 400);
		return () => clearTimeout(timer);
	}, [unseen, router]);
	return null;
}
