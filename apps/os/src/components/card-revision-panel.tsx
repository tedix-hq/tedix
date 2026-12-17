import type { RefObject } from "react";
import { CardRevisionDiff } from "@/components/card-revision-diff";
import {
	CardRevisionActions,
	CardRevisionSelectionPopover,
	CardRevisionStyle,
} from "@/components/card-revision-actions";
import { CardRevisionList } from "@/components/card-revision-list";
import { useCardRevisions } from "@/components/use-card-revisions";

export interface CardRevisionTarget {
	requestId: string;
	version: number;
}

export function CardRevisionPanel({
	target,
	disabled = false,
	onRevising,
	cardRef,
	onOpen,
	contentKind = "text",
	agentName = "owning agent",
	openRequest = 0,
}: {
	/** Increment to open the change form, as the card's Change… button does. */
	openRequest?: number;
	target: CardRevisionTarget;
	disabled?: boolean;
	onRevising?: (pending: boolean) => void;
	cardRef?: RefObject<HTMLElement | null>;
	onOpen?: () => void;
	contentKind?: "email" | "plan" | "text";
	agentName?: string;
}) {
	const state = useCardRevisions({
		target,
		disabled,
		onRevising,
		cardRef,
		onOpen,
		contentKind,
		openRequest,
	});
	const { changes, regenerate, restore, keep, remember, reviewRule, history } =
		state;
	const error =
		changes.error ||
		regenerate.error ||
		restore.error ||
		keep.error ||
		remember.error ||
		reviewRule.error ||
		history.error;
	return (
		<section
			ref={state.panel}
			className="grid min-w-0 gap-3"
			aria-label="Card revisions"
		>
			<CardRevisionSelectionPopover state={state} />
			<CardRevisionActions
				state={state}
				disabled={disabled}
				agentName={agentName}
			/>
			<CardRevisionDiff state={state} disabled={disabled} />
			<CardRevisionStyle
				state={state}
				target={target}
				disabled={disabled}
				contentKind={contentKind}
			/>
			<CardRevisionList state={state} disabled={disabled} />
			{error && <p role="alert">{error.message}</p>}
		</section>
	);
}
