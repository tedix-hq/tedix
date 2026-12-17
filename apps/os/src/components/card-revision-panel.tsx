import type { RefObject } from "react";
import { CardRevisionDiff } from "@/components/card-revision-diff";
import {
	CardRevisionActions,
	CardRevisionSelectionPopover,
	CardRevisionStyle,
} from "@/components/card-revision-actions";
import { CardRevisionList } from "@/components/card-revision-list";
import { Alert } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { useCardRevisions } from "@/components/use-card-revisions";
import { errorMessage } from "@/lib/orpc-error";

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
	const actions = [changes, regenerate, restore, keep, remember, reviewRule];
	const failedAction = actions.find((action) => action.isError);
	const failure = failedAction
		? {
				error: failedAction.error,
				fallback: "Could not finish that card revision action.",
				retry: failedAction.retry,
				retryDisabled:
					disabled ||
					state.revising ||
					actions.some((action) => action.isPending),
			}
		: history.isError
			? {
					error: history.error,
					fallback: "Could not load the card's version history.",
					retry: () =>
						void (history.isFetchNextPageError
							? history.fetchNextPage()
							: history.refetch()),
					retryDisabled: history.isFetching,
				}
			: undefined;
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
			{failure && (
				<Alert
					variant="destructive"
					description={errorMessage(failure.error, failure.fallback)}
					action={
						<Button
							type="button"
							variant="outline"
							size="sm"
							onClick={failure.retry}
							disabled={failure.retryDisabled}
						>
							Try again
						</Button>
					}
				/>
			)}
		</section>
	);
}
