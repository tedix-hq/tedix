import type { ListWorkAttemptStepsResult } from "@tedix/api-contract/schemas/work-attempt-steps";
import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Label } from "@/components/kumo/label";
import { Textarea } from "@/components/kumo/textarea";
import { WorkRunStopConfirm } from "@/components/work-item-run";
import { errorMessage } from "@/lib/orpc-error";
import type { WorkRunDraft } from "@/lib/work-run-drafts";

const FOLLOW_UP_MAX_LENGTH = 4_000;

export type FeedbackDraft = {
	reference: string;
	text: string;
	requestId?: string;
};

export function useRunFollowUp({
	run,
	reviewDraft,
	onReviewDraftChange,
	savedDraft,
	onSavedDraftChange,
	onSend,
	sending,
	sessionDelivery,
}: {
	run: ListWorkAttemptStepsResult;
	reviewDraft?: FeedbackDraft;
	onReviewDraftChange?: (draft: FeedbackDraft | null) => void;
	savedDraft?: WorkRunDraft;
	onSavedDraftChange?: (draft: WorkRunDraft | null) => void;
	onSend?: (
		body: string,
		interrupt?: boolean,
		repositoryFeedbackRequestId?: string,
		clientRequestId?: string,
	) => Promise<unknown>;
	sending: boolean;
	sessionDelivery?: "runner" | "workstation";
}) {
	const [draft, setDraft] = useState("");
	const reviewReference = reviewDraft?.reference ?? savedDraft?.reference;
	const draftField = useRef<HTMLTextAreaElement>(null);
	const [confirmStop, setConfirmStop] = useState(false);
	const stopRequested = run.messages.some((message) => message.kind === "stop");
	const fieldId = `work-run-follow-up-${run.attemptId ?? "none"}`;
	const canSendReview = Boolean(
		run.capabilities?.repositoryFeedback && !stopRequested,
	);
	const followUpOnly = sessionDelivery !== undefined;
	const workstationDelivery = sessionDelivery === "workstation";
	const canSendFollowUp = workstationDelivery
		? run.capabilities?.repositoryFeedback === true
		: (run.capabilities?.followUp ?? !followUpOnly);
	const canInterrupt =
		!followUpOnly && canSendFollowUp && (run.capabilities?.interrupt ?? true);
	const canStop = !followUpOnly && (run.capabilities?.stop ?? true);
	const showComposer = Boolean(
		onSend && (canSendFollowUp || (reviewReference && canSendReview)),
	);
	const followUpLimit = Math.max(
		0,
		FOLLOW_UP_MAX_LENGTH - (reviewReference ? reviewReference.length + 2 : 0),
	);
	const currentDraft = reviewDraft?.text ?? savedDraft?.text ?? draft;
	const draftText = currentDraft.trim();
	const canSendDraft =
		draftText.length > 0 &&
		draftText.length <= followUpLimit &&
		(!followUpOnly || !stopRequested) &&
		(reviewReference ? canSendReview : canSendFollowUp) &&
		!sending;
	const addReference = (reference: string) => {
		if (reference === reviewReference) return;
		if (onReviewDraftChange) {
			onReviewDraftChange({ reference, text: currentDraft });
		} else if (onSavedDraftChange && run.attemptId) {
			onSavedDraftChange({
				attemptId: run.attemptId,
				text: currentDraft,
				reference,
				updatedAt: Date.now(),
			});
		}
	};
	const removeReference = () => {
		if (onReviewDraftChange) {
			setDraft(currentDraft);
			onReviewDraftChange(null);
		} else if (onSavedDraftChange && run.attemptId) {
			if (currentDraft) {
				onSavedDraftChange({
					attemptId: run.attemptId,
					text: currentDraft,
					updatedAt: Date.now(),
				});
			} else {
				onSavedDraftChange(null);
			}
		}
	};
	const sendDraft = (interrupt: boolean) => {
		if (
			!canSendDraft ||
			!onSend ||
			(interrupt && (!canInterrupt || reviewReference))
		)
			return;
		let send: Promise<unknown>;
		if (reviewDraft) {
			const requestId = reviewDraft.requestId ?? crypto.randomUUID();
			if (!reviewDraft.requestId)
				onReviewDraftChange?.({ ...reviewDraft, requestId });
			send = onSend(
				`${draftText}\n\n${reviewDraft.reference}`,
				false,
				requestId,
			);
		} else if (savedDraft?.reference) {
			const requestId = savedDraft.requestId ?? crypto.randomUUID();
			onSavedDraftChange?.({
				...savedDraft,
				requestId,
				queued: true,
				updatedAt: Date.now(),
			});
			send = onSend(
				`${draftText}\n\n${savedDraft.reference}`,
				false,
				requestId,
			);
		} else if (onSavedDraftChange && run.attemptId) {
			const requestId =
				savedDraft && savedDraft.interrupt === interrupt && savedDraft.requestId
					? savedDraft.requestId
					: crypto.randomUUID();
			onSavedDraftChange({
				attemptId: run.attemptId,
				text: currentDraft,
				interrupt,
				requestId,
				queued: true,
				...(workstationDelivery ? { requiresDelivery: true } : {}),
				updatedAt: Date.now(),
			});
			send = workstationDelivery
				? onSend(draftText, false, requestId)
				: onSend(draftText, interrupt, undefined, requestId);
		} else {
			send = onSend(draftText, interrupt);
		}
		void send.then(
			() => {
				setDraft("");
				if (reviewDraft) onReviewDraftChange?.(null);
				if (onSavedDraftChange) onSavedDraftChange(null);
			},
			() => {},
		);
	};

	useLayoutEffect(() => {
		if (reviewReference) draftField.current?.focus();
	}, [reviewReference]);

	const changeDraft = (value: string) => {
		if (reviewDraft) {
			onReviewDraftChange?.({
				...reviewDraft,
				text: value,
				requestId:
					value.trim() === draftText ? reviewDraft.requestId : undefined,
			});
		} else if (onSavedDraftChange && run.attemptId) {
			if (!value && !savedDraft?.reference) {
				onSavedDraftChange(null);
			} else {
				const unchanged = value.trim() === draftText;
				onSavedDraftChange({
					attemptId: run.attemptId,
					text: value,
					...(savedDraft?.reference ? { reference: savedDraft.reference } : {}),
					...(unchanged && savedDraft?.interrupt !== undefined
						? { interrupt: savedDraft.interrupt }
						: {}),
					...(unchanged && savedDraft?.requestId
						? { requestId: savedDraft.requestId }
						: {}),
					updatedAt: Date.now(),
				});
			}
		} else {
			setDraft(value);
		}
	};

	return {
		fieldId,
		draftField,
		followUpOnly,
		stopRequested,
		canSendReview,
		canInterrupt,
		canStop,
		showComposer,
		followUpLimit,
		reviewReference,
		currentDraft,
		draftText,
		canSendDraft,
		confirmStop,
		setConfirmStop,
		addReference,
		removeReference,
		sendDraft,
		changeDraft,
	};
}

export function RunControls({
	followUp,
	savedDraft,
	sending,
	sendError,
	onStop,
	stopping,
	stopError,
}: {
	followUp: ReturnType<typeof useRunFollowUp>;
	savedDraft?: WorkRunDraft;
	sending: boolean;
	sendError?: unknown;
	onStop?: () => Promise<unknown>;
	stopping: boolean;
	stopError?: unknown;
}) {
	const {
		fieldId,
		draftField,
		followUpOnly,
		stopRequested,
		canSendReview,
		canInterrupt,
		canStop,
		showComposer,
		followUpLimit,
		reviewReference,
		currentDraft,
		draftText,
		canSendDraft,
		confirmStop,
		setConfirmStop,
		removeReference,
		sendDraft,
		changeDraft,
	} = followUp;
	return (
		<form
			className="grid gap-3"
			onSubmit={(event) => {
				event.preventDefault();
				sendDraft(false);
			}}
		>
			{showComposer ? (
				<>
					<Label htmlFor={fieldId}>
						{reviewReference ? "Send change feedback" : "Send a follow-up"}
					</Label>
					<Textarea
						ref={draftField}
						id={fieldId}
						value={currentDraft}
						onChange={(event) => changeDraft(event.target.value)}
						maxLength={followUpLimit}
						disabled={sending || (followUpOnly && Boolean(savedDraft?.queued))}
						placeholder={
							reviewReference
								? "What should the agent change?"
								: canInterrupt
									? "The agent reads it when its current step ends. Send now stops that step first."
									: "The agent reads it when its current step ends."
						}
					/>
				</>
			) : null}
			{showComposer && reviewReference ? (
				<div className="grid min-w-0 gap-2 rounded-md border border-kumo-hairline p-3">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<span className="font-medium">Change reference</span>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							disabled={sending}
							onClick={removeReference}
						>
							Remove reference
						</Button>
					</div>
					<p className="m-0 whitespace-pre-wrap break-words text-kumo-subtle">
						{reviewReference}
					</p>
					{draftText.length > followUpLimit ? (
						<p role="status" className="m-0">
							Shorten the follow-up to fit with this change reference.
						</p>
					) : null}
					{!canSendReview ? (
						<p role="status" className="m-0">
							This run can no longer receive change feedback.
						</p>
					) : null}
				</div>
			) : null}
			{followUpOnly && savedDraft?.queued && !sending ? (
				<p role="status" className="m-0">
					Send unconfirmed. Retry to check or send the same follow-up.
				</p>
			) : null}
			{sendError ? (
				<p role="alert" className="m-0">
					{errorMessage(
						sendError,
						followUpOnly
							? "The follow-up could not be confirmed."
							: "The follow-up could not be sent.",
					)}
				</p>
			) : null}
			<div className="flex flex-wrap items-center gap-2">
				{showComposer ? (
					<Button type="submit" disabled={!canSendDraft}>
						{sending
							? "Sending…"
							: followUpOnly && savedDraft?.queued
								? "Retry send"
								: "Send"}
					</Button>
				) : null}
				{canInterrupt && !reviewReference ? (
					<Button
						type="button"
						variant="outline"
						disabled={!canSendDraft}
						onClick={() => sendDraft(true)}
					>
						Send now
					</Button>
				) : null}
				{canStop ? (
					<Button
						type="button"
						variant="outline"
						disabled={stopRequested}
						onClick={() => setConfirmStop(true)}
					>
						{stopRequested ? "Stop requested" : "Stop run"}
					</Button>
				) : null}
			</div>
			{canStop ? (
				<WorkRunStopConfirm
					open={confirmStop}
					onOpenChange={setConfirmStop}
					onStop={onStop}
					stopping={stopping}
					stopError={stopError}
				/>
			) : null}
		</form>
	);
}
