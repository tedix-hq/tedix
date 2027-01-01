import { X } from "@phosphor-icons/react";
import { useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { LoadingArea } from "@/components/loading-area";
import { OutputContentView } from "@/components/output-content";
import { SheetChangeList } from "@/components/sheet-change-list";
import { stagedOutputDiff } from "@/lib/staged-output-diff";
import { useOutputContentWithImages } from "@/lib/use-output-assets";
import type { WorkspaceChatClient } from "@/lib/workspace-chat-client";
import type { StagedOutputPreview } from "@/lib/workspace-chat-staged";
import type { ChatApproval } from "@/lib/workspace-chat-state";
import { germanCopy } from "@/shared/os-copy-de";
import {
	type SheetChange,
	sheetChanges,
} from "@tedix/api-contract/utils/sheet-changes";

const changesTitle = ({ length }: readonly SheetChange[]) =>
	length === 1
		? germanCopy("1 change is saved", "1 Änderung wird gespeichert")
		: germanCopy(
				`All ${length} changes that are saved`,
				`Alle ${length} Änderungen, die gespeichert werden`,
			);

function PreviewContent({ preview }: { preview: StagedOutputPreview }) {
	const { output, baseContent } = preview;
	const isNew = preview.baseRevision === null;
	const marks = useMemo(
		() => stagedOutputDiff(baseContent, output.content),
		[baseContent, output.content],
	);
	const changes = useMemo(
		() =>
			baseContent?.kind === "sheet" && output.content.kind === "sheet"
				? sheetChanges(baseContent, output.content)
				: [],
		[baseContent, output.content],
	);
	const content = useOutputContentWithImages(output.id, output.content);
	return (
		<>
			{changes.length ? (
				<section className="grid gap-1" aria-label={changesTitle(changes)}>
					<Text as="h3" role="label">
						{changesTitle(changes)}
					</Text>
					<SheetChangeList
						changes={changes}
						className="max-h-60 overflow-auto"
					/>
				</section>
			) : null}
			<Text role="caption" tone="secondary">
				{isNew
					? "A new file. It is saved when you accept it."
					: "Changes are outlined."}
				{marks.removed
					? ` ${marks.removed} removed ${marks.removed === 1 ? "item is" : "items are"} no longer shown.`
					: ""}
			</Text>
			<OutputContentView
				content={content}
				allowFileEmbeds={false}
				stagedMarks={isNew ? undefined : marks}
			/>
		</>
	);
}

export function WorkspaceChatStagedPreview({
	approval,
	client,
	ready,
	onClose,
}: {
	approval: ChatApproval;
	client: WorkspaceChatClient;
	ready: boolean;
	onClose: () => void;
}) {
	const { approvalId, staged } = approval;
	const closeButton = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		closeButton.current?.focus({ preventScroll: true });
	}, []);
	const [attempt, setAttempt] = useState(0);
	const [result, setResult] = useState<{
		staged: ChatApproval["staged"];
		attempt: number;
		preview: StagedOutputPreview | null;
	}>();
	useEffect(() => {
		if (!ready) {
			setResult(undefined);
			return;
		}
		let active = true;
		const finish = (preview: StagedOutputPreview | null) => {
			if (active) setResult({ staged, attempt, preview });
		};
		void client.readStaged?.(approvalId).then(finish, () => finish(null));
		return () => {
			active = false;
		};
	}, [approvalId, attempt, client, ready, staged]);
	const current =
		ready && result?.staged === staged && result?.attempt === attempt
			? result
			: undefined;
	const preview = current?.preview;
	const decide = (decision: "approve" | "deny") => {
		client.decideApproval(approvalId, decision);
		onClose();
	};
	return (
		<section
			aria-label="Preview"
			className="flex h-full min-h-0 min-w-0 flex-col bg-kumo-base"
		>
			<header className="flex flex-wrap items-center gap-2 border-b border-kumo-line p-3">
				<div className="mr-auto min-w-0 space-y-1">
					<Badge variant="warning">Not saved yet</Badge>
					<Text as="h2" role="section">
						{preview?.output.title ?? approval.title}
					</Text>
				</div>
				<Button
					size="sm"
					variant="outline"
					disabled={!preview}
					onClick={() => decide("deny")}
				>
					Reject
				</Button>
				<Button size="sm" disabled={!preview} onClick={() => decide("approve")}>
					Accept
				</Button>
				<Button
					ref={closeButton}
					size="icon-sm"
					variant="ghost"
					aria-label="Close preview"
					onClick={onClose}
					icon={<X />}
				/>
			</header>
			<div className="min-h-0 flex-1 space-y-2 overflow-auto p-3">
				{preview ? (
					<PreviewContent preview={preview} />
				) : current ? (
					<div className="flex flex-wrap items-center gap-2" role="status">
						<Text role="body">This preview is unavailable.</Text>
						<Button
							size="sm"
							variant="outline"
							onClick={() => setAttempt(attempt + 1)}
						>
							Try again
						</Button>
					</div>
				) : (
					<LoadingArea
						label={
							ready ? "Loading the preview" : "Waiting for chat to reconnect"
						}
					/>
				)}
			</div>
		</section>
	);
}
