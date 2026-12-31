import { useState } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Input } from "@/components/kumo/input";
import { Text } from "@/components/kumo/text";

export function AppDraftCombineActions({
	needsCombine,
	disabled,
	comparing,
	onAskAgent,
	onCompare,
}: {
	needsCombine: boolean;
	disabled: boolean;
	comparing: boolean;
	onAskAgent?: () => void;
	onCompare: () => void;
}) {
	return (
		<div className="flex flex-wrap items-center gap-2">
			{onAskAgent && (
				<Button
					size="sm"
					variant={needsCombine ? "default" : "secondary"}
					disabled={disabled}
					onClick={onAskAgent}
				>
					Ask an agent to combine them
				</Button>
			)}
			<Button
				size="sm"
				variant={needsCombine && !onAskAgent ? "default" : "secondary"}
				disabled={disabled}
				onClick={onCompare}
			>
				{comparing ? "Comparing…" : "Combine by hand"}
			</Button>
		</div>
	);
}

export function AppDraftActions({
	title,
	busy,
	editing,
	previewing,
	publishBlocked,
	publishing,
	discarding,
	publishLabel,
	reason,
	onReasonChange,
	onPublish,
	onPreviewChange,
	onEdit,
	onDiscard,
}: {
	title: string;
	busy: boolean;
	editing: boolean;
	previewing: boolean;
	publishBlocked: boolean;
	publishing: boolean;
	discarding: boolean;
	publishLabel: string;
	reason: string;
	onReasonChange: (reason: string) => void;
	onPublish?: () => void;
	onPreviewChange: (open: boolean) => void;
	onEdit?: () => void;
	onDiscard: () => void;
}) {
	const [noting, setNoting] = useState(false);
	return (
		<>
			<div className="flex flex-wrap items-center gap-2">
				{onPublish && (
					<Button
						size="sm"
						disabled={busy || publishBlocked}
						onClick={onPublish}
					>
						{publishing ? "Publishing…" : publishLabel}
					</Button>
				)}
				<Button
					size="sm"
					variant="secondary"
					aria-pressed={previewing}
					disabled={editing}
					onClick={() => onPreviewChange(!previewing)}
				>
					{previewing ? "Hide preview" : "Preview"}
				</Button>
				{onEdit && (
					<Button
						size="sm"
						variant="secondary"
						disabled={busy}
						onClick={onEdit}
					>
						Edit
					</Button>
				)}
				<Button size="sm" variant="ghost" disabled={busy} onClick={onDiscard}>
					{discarding ? "Discarding…" : "Discard"}
				</Button>
				{!noting && (
					<Button size="sm" variant="ghost" onClick={() => setNoting(true)}>
						Add a note
					</Button>
				)}
			</div>
			{noting && (
				<Input
					aria-label={`Note on your decision about ${title}`}
					placeholder="Why you are publishing or discarding this (optional)"
					value={reason}
					onChange={(event) => onReasonChange(event.target.value)}
					maxLength={4000}
				/>
			)}
			<Text as="p" role="label" tone="secondary" className="m-0">
				Publishing updates the app for everyone in this workspace. Earlier
				versions stay in Version history.
			</Text>
		</>
	);
}

export function AppDraftActionError({
	approvedButUnpublished,
	message,
	busy,
	onRefresh,
}: {
	approvedButUnpublished: boolean;
	message: string;
	busy: boolean;
	onRefresh?: () => Promise<void>;
}) {
	return (
		<Alert variant="destructive">
			<AlertTitle>
				{approvedButUnpublished
					? "This change is approved but not published yet"
					: "Could not finish your action"}
			</AlertTitle>
			<AlertDescription>
				{message}
				{onRefresh && (
					<Button
						size="sm"
						variant="secondary"
						disabled={busy}
						onClick={onRefresh}
					>
						Refresh changes
					</Button>
				)}
			</AlertDescription>
		</Alert>
	);
}
