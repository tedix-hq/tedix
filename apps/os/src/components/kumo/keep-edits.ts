import { createContext, type FocusEvent, useContext, useRef } from "react";

type Field = HTMLInputElement | HTMLTextAreaElement | HTMLElement;
type Edits = Map<Field, string>;

const textOf = (field: Field) =>
	"value" in field ? String(field.value) : (field.textContent ?? "");

export const EditsContext = createContext<Edits | null>(null);

/**
 * Keeps a dialog or sheet open when a swipe or a press beside it would throw
 * away text typed in it. Its buttons and Escape still close it. Search boxes
 * do not count: nothing is lost with them.
 */
export function useKeepEdits<
	Details extends { reason: string; cancel: () => void },
>(onOpenChange: ((open: boolean, details: Details) => void) | undefined) {
	const edits = useRef<Edits>(new Map()).current;
	return {
		edits,
		onOpenChange: (open: boolean, details: Details) => {
			const byAccident =
				!open &&
				(details.reason === "swipe" || details.reason === "outside-press");
			if (
				byAccident &&
				[...edits].some(
					([field, before]) => field.isConnected && textOf(field) !== before,
				)
			) {
				details.cancel();
				return;
			}
			if (!open) edits.clear();
			onOpenChange?.(open, details);
		},
	};
}

/** For the surface around the fields: remembers each one's text on first focus. */
export function useRememberFields() {
	const edits = useContext(EditsContext);
	return ({ target }: FocusEvent<HTMLElement>) => {
		if (!edits || !(target instanceof HTMLElement) || edits.has(target)) return;
		if (
			target.matches(
				"textarea, [contenteditable=true], input:not([type=search], [type=checkbox], [type=radio], [role=combobox])",
			)
		)
			edits.set(target, textOf(target));
	};
}
