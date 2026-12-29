import { useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import { Text } from "@/components/kumo/text";
import { useArchiveWithConfirmation } from "@/components/output-archive-confirmation";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { refreshWorkspaceItems } from "@/lib/refresh-workspace-items";
import type { ChatApproval } from "@/lib/workspace-chat-state";

/** A file one approved change saved. Revision 1 means the change created it. */
type ReplyChange = { approvalId: string; title: string } & (
	| { outputId: string; revision: number }
	| { fileAction: true }
	| { folderChangeId: string }
);

/** Proposals of one reply still waiting for a decision. */
export function waitingApprovals(approvals: ChatApproval[]): ChatApproval[] {
	return approvals.filter(
		(approval) => approval.decision === null && !approval.execution,
	);
}

/** The files a reply's approved changes saved, in the order they landed. */
export function appliedChanges(approvals: ChatApproval[]): ReplyChange[] {
	return approvals.flatMap((approval): ReplyChange[] => {
		const execution = approval.execution;
		if (execution?.status !== "applied") return [];
		const change = {
			approvalId: approval.approvalId,
			title: approval.target?.title ?? approval.title,
		};
		if (execution.undoFileAction) return [{ ...change, fileAction: true }];
		if (execution.folderChange)
			return [{ ...change, folderChangeId: execution.folderChange.changeId }];
		return execution.output ? [{ ...change, ...execution.output }] : [];
	});
}

type UndoResult = { title: string; undone: boolean; reason?: string };

/**
 * Take one change back as a person's own save: a created file is archived
 * (it can be restored), a changed file gets the version before the change
 * as a new version. A file changed again since is left alone.
 */
async function undoChange(
	change: ReplyChange,
	workspaceId: string | undefined,
	archiveWithConfirmation: ReturnType<typeof useArchiveWithConfirmation>,
): Promise<UndoResult> {
	const { title } = change;
	try {
		if ("fileAction" in change) {
			if (!workspaceId) throw new Error("the workspace is unavailable");
			const undone = await archiveWithConfirmation(
				title,
				(acknowledgeDependents) =>
					osApi.osWorkspaces.workspaces.undoFileAction({
						workspaceId,
						approvalId: change.approvalId,
						acknowledgeDependents,
					}),
			);
			return undone
				? { title, undone: true }
				: { title, undone: false, reason: "archiving was canceled" };
		}
		if ("folderChangeId" in change) {
			if (!workspaceId) throw new Error("the workspace is unavailable");
			await osApi.osWorkspaces.workspaces.useLocalFolder({
				workspaceId,
				action: "undo",
				changeId: change.folderChangeId,
			});
			return { title, undone: true };
		}
		const { outputId, revision } = change;
		const current = await osApi.osWorkspaces.outputs.get({ outputId });
		if (current.output.status === "archived")
			return { title, undone: false, reason: "it is archived" };
		if (current.currentRevision.revision !== revision)
			return { title, undone: false, reason: "it changed again since" };
		if (revision === 1) {
			const archived = await archiveWithConfirmation(
				current.output.title,
				async (keys) => {
					if (keys) {
						const latest = await osApi.osWorkspaces.outputs.get({ outputId });
						if (latest.currentRevision.revision !== revision)
							throw new Error("it changed again since");
						if (latest.output.status === "archived")
							throw new Error("it is archived");
					}
					return osApi.osWorkspaces.outputs.archive({
						outputId,
						...(keys ? { acknowledgeDependents: keys } : {}),
					});
				},
			);
			return archived
				? { title, undone: true }
				: { title, undone: false, reason: "archiving was canceled" };
		}
		const history = await osApi.osWorkspaces.outputs.history({
			outputId,
			revision: revision - 1,
		});
		const content = history.revisions.find(
			(item) => item.revision === revision - 1,
		)?.content;
		if (!content)
			return {
				title,
				undone: false,
				reason: "the earlier version is not available",
			};
		await osApi.osWorkspaces.outputs.revise({
			outputId,
			content,
			expectedRevisionId: current.currentRevision.id,
			note: "Undid an agent change from workspace chat",
		});
		return { title, undone: true };
	} catch (error) {
		return {
			title,
			undone: false,
			reason: errorMessage(error, "it could not be changed back"),
		};
	}
}

function undoSummary(results: UndoResult[]): string {
	const undone = results.filter((result) => result.undone).length;
	const missed = results.filter((result) => !result.undone);
	const head =
		missed.length === 0
			? undone === 1
				? "Undid 1 change."
				: `Undid ${undone} changes.`
			: `Undid ${undone} of ${results.length} changes.`;
	return [
		head,
		...missed.map(
			(result) => `${result.title} was not undone: ${result.reason}.`,
		),
	].join(" ");
}

/**
 * Buttons for a whole reply: approve every waiting proposal at once, and
 * take back every change the reply applied. Each card keeps its own buttons.
 */
export function ReplyApprovalActions({
	approvals,
	workspaceId,
	approvingAll,
	onApproveAll,
}: {
	approvals: ChatApproval[];
	workspaceId?: string;
	approvingAll: boolean;
	onApproveAll: (approvalIds: string[]) => void;
}) {
	const queryClient = useQueryClient();
	const archiveWithConfirmation = useArchiveWithConfirmation();
	const waiting = waitingApprovals(approvals);
	const changes = appliedChanges(approvals);
	const held = waiting.filter((approval) => !approval.staged);
	const [undoing, setUndoing] = useState(false);
	const [summary, setSummary] = useState<string | null>(null);
	const showApprove = held.length >= 2;
	const showUndo = waiting.length === 0 && changes.length > 0 && !summary;
	if (!showApprove && !showUndo && !summary) return null;
	const undoAll = async () => {
		setUndoing(true);
		const results: UndoResult[] = [];
		// Newest first, so a file changed twice by one reply ends where it began.
		for (const change of [...changes].reverse())
			results.push(
				await undoChange(change, workspaceId, archiveWithConfirmation),
			);
		await refreshWorkspaceItems(queryClient);
		setUndoing(false);
		setSummary(undoSummary(results));
	};
	return (
		<div
			className="workspace-chat-reply-actions"
			data-testid="workspace-chat-reply-actions"
		>
			{showApprove ? (
				<Button
					disabled={approvingAll}
					onClick={() =>
						onApproveAll(held.map((approval) => approval.approvalId))
					}
					size="sm"
				>
					{approvingAll ? "Approving all…" : `Approve all (${held.length})`}
				</Button>
			) : null}
			{showUndo ? (
				<Button
					disabled={undoing}
					onClick={() => void undoAll()}
					size="sm"
					variant="outline"
				>
					{undoing ? "Undoing…" : "Undo all from this reply"}
				</Button>
			) : null}
			{summary ? <UndoSummary text={summary} /> : null}
		</div>
	);
}

function UndoSummary({ text }: { text: string }) {
	return (
		<Text role="caption" tone="secondary" aria-live="polite">
			{text}
		</Text>
	);
}
