import { type ShareImpact, shareImpactSentences } from "./share-status";
import { Button } from "@/components/kumo/button";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { useMutation } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";

const UNDO_MS = 15_000;

/** What can be put back, for a short while after access was taken away. */
type UndoOffer = { text: string; run: () => Promise<unknown> };

/**
 * Holds one Undo offer for a short time. Undo runs the opposite change
 * through the same guarded calls, then clears itself.
 */
export function useUndoOffer(onDone: () => void) {
	const [offer, setOffer] = useState<UndoOffer | null>(null);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(
		() => () => {
			if (timer.current) clearTimeout(timer.current);
		},
		[],
	);
	const show = (next: UndoOffer | null) => {
		if (timer.current) clearTimeout(timer.current);
		timer.current = next ? setTimeout(() => setOffer(null), UNDO_MS) : null;
		setOffer(next);
	};
	const undo = useMutation({
		mutationFn: (current: UndoOffer) => current.run(),
		onSuccess: () => show(null),
		onSettled: onDone,
	});
	return { offer, show, undo };
}

/** What was done, with Undo, right after access was taken away. */
export function UndoNotice(props: { undo: ReturnType<typeof useUndoOffer> }) {
	const { offer, undo } = props.undo;
	if (!offer) return null;
	return (
		<Surface
			className="flex flex-wrap items-center gap-2 px-3 py-2"
			aria-live="polite"
			data-share-undo
		>
			<Text as="span" role="label" className="m-0 min-w-0 flex-1">
				{undo.isError ? "Couldn't undo that. Try again." : offer.text}
			</Text>
			<Button
				size="sm"
				variant="secondary"
				loading={undo.isPending}
				disabled={undo.isPending}
				onClick={() => undo.mutate(offer)}
			>
				Undo
			</Button>
		</Surface>
	);
}

/** The server's answer in sentences, inside a confirmation. */
export function ImpactSentences(props: {
	impact: ShareImpact;
	noun: string;
	organization: string;
	person?: boolean;
}) {
	return (
		<div className="grid gap-1" data-share-impact>
			{shareImpactSentences(props.impact, props).map((sentence) => (
				<p key={sentence} className="m-0">
					{sentence}
				</p>
			))}
		</div>
	);
}
