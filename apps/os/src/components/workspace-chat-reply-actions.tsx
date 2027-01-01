import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { StagedAppDraft } from "@tedix/api-contract/schemas/workspace-app-draft";
import { Button } from "@/components/kumo/button";
import { Checkbox } from "@/components/kumo/checkbox";
import { Text } from "@/components/kumo/text";
import { useArchiveWithConfirmation } from "@/components/output-archive-confirmation";
import {
	ReplyChangeDetails,
	ReplyChangeTitle,
} from "@/components/workspace-chat-reply-change-details";
import { osQuery } from "@/lib/os-query-options";
import { refreshWorkspaceItems } from "@/lib/refresh-workspace-items";
import type { ChatApproval } from "@/lib/workspace-chat-state";
import {
	appliedChanges,
	canUndoReplyChange,
	keepUndone,
	publishedAppChange,
	type ReplyChange,
	undoGroups,
	undoReplyChanges,
} from "@/lib/workspace-reply-changes";

/** Proposals of one reply still waiting for a decision. */
export function waitingApprovals(approvals: ChatApproval[]): ChatApproval[] {
	return approvals.filter(
		(approval) => approval.decision === null && !approval.execution,
	);
}

type UndoResult = { title: string; reason?: string };

function undoSummary(results: UndoResult[]): string {
	const missed = results.filter((result) => result.reason);
	const undone = results.length - missed.length;
	const head =
		missed.length > 0
			? `Undid ${undone} of ${results.length} changes.`
			: undone === 1
				? "Undid 1 change."
				: `Undid ${undone} changes.`;
	return [
		head,
		...missed.map(({ title, reason }) => `${title} was not undone: ${reason}.`),
	].join(" ");
}

export function ReplyApprovalActions({
	approvals,
	appDrafts = [],
	turnId,
	undoneChanges,
	workspaceId,
	approvingAll,
	onApproveAll,
}: {
	approvals: ChatApproval[];
	appDrafts?: StagedAppDraft[];
	turnId: string;
	/** Changes the chat already keeps as undone. */
	undoneChanges?: readonly string[];
	workspaceId?: string;
	approvingAll: boolean;
	onApproveAll: (approvalIds: string[]) => void;
}) {
	const [open, setOpen] = useState(false);
	const queryClient = useQueryClient();
	const archiveWithConfirmation = useArchiveWithConfirmation();
	const waiting = waitingApprovals(approvals);
	const held = waiting.filter((approval) => !approval.staged);
	const appProposals = useQueries({
		queries: appDrafts.map(({ proposalId }) =>
			osQuery.osWorkspaces.collaboration.get.queryOptions({
				input: { proposalId },
				enabled: open,
			}),
		),
	});
	const approvalsApplied = appliedChanges(approvals);
	const changes = [
		...approvalsApplied,
		...appDrafts.flatMap((draft, index) =>
			publishedAppChange(draft, appProposals[index]?.data?.proposal),
		),
	];
	const [excluded, setExcluded] = useState<ReadonlySet<string>>(new Set());
	const [undoneHere, setUndoneHere] = useState<ReadonlySet<string>>(new Set());
	const undone = new Set([...(undoneChanges ?? []), ...undoneHere]);
	const [undoing, setUndoing] = useState(false);
	const [summary, setSummary] = useState<string | null>(null);
	const canUndo = (change: ReplyChange) =>
		waiting.length === 0 &&
		canUndoReplyChange(change) &&
		!undone.has(change.id);
	const undoable = changes.filter(canUndo);
	const selected = undoable.filter(({ id }) => !excluded.has(id));

	const undo = async (requested: ReplyChange[]) => {
		if (undoing) return;
		setUndoing(true);
		const results: UndoResult[] = [];
		const restored = new Set(undoneHere);
		let unsaved = false;
		try {
			for (const group of undoGroups(requested)) {
				const reason = await undoReplyChanges(
					group,
					workspaceId,
					archiveWithConfirmation,
				);
				for (const { id, title } of group) {
					if (!reason) restored.add(id);
					results.push({ title, reason });
				}
				// The server keeps a file action's own undo.
				if (!reason && group[0]!.kind !== "file_action")
					unsaved ||= !(await keepUndone(
						workspaceId,
						group.map(({ id }) => id),
						turnId,
					));
			}
			setUndoneHere(restored);
			setSummary(
				unsaved
					? `${undoSummary(results)} The chat could not save this, so a reload may offer Undo again.`
					: undoSummary(results),
			);
			await Promise.all([
				refreshWorkspaceItems(queryClient),
				requested.some((change) => change.kind === "app_revision") &&
					queryClient.invalidateQueries({
						queryKey: osQuery.osAppRuntime.key(),
					}),
			]);
		} finally {
			setUndoing(false);
		}
	};

	if (held.length < 2 && !approvalsApplied.length && !appDrafts.length)
		return null;
	return (
		<div className="workspace-chat-reply-actions min-w-0">
			{held.length >= 2 && (
				<Button
					size="sm"
					disabled={approvingAll}
					onClick={() => onApproveAll(held.map(({ approvalId }) => approvalId))}
				>
					{approvingAll ? "Approving all…" : `Approve all (${held.length})`}
				</Button>
			)}
			{(approvalsApplied.length > 0 || appDrafts.length > 0) && (
				<Button
					size="sm"
					variant="outline"
					aria-expanded={open}
					onClick={() => setOpen(!open)}
				>
					{open ? "Hide changes from this reply" : "Changes from this reply"}
				</Button>
			)}
			{open && (
				<section
					aria-label="Changes from this reply"
					className="grid min-w-0 gap-3 rounded-xl border border-kumo-line p-3"
				>
					<Text as="p" role="caption" tone="secondary">
						Changes recorded for this reply. Undo restores earlier versions or
						archives files this reply created. Newer versions are kept.
					</Text>
					{appProposals.some((query) => query.isPending) && (
						<Text as="p" role="caption" aria-live="polite">
							Checking which app drafts were published…
						</Text>
					)}
					{appProposals.some((query) => query.isError) && (
						<Text as="p" role="caption" tone="warning">
							Some app changes could not be loaded.
						</Text>
					)}
					{changes.length === 0 &&
						appProposals.every((query) => query.isSuccess) && (
							<Text as="p" role="caption">
								No applied changes were recorded.
							</Text>
						)}
					<ul className="m-0 grid min-w-0 list-none divide-y divide-kumo-line p-0">
						{changes.map((change) => (
							<li key={change.id} className="grid min-w-0 gap-2 py-3">
								<div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
									{canUndo(change) && (
										<Checkbox
											aria-label={`Select ${change.title} to undo`}
											checked={!excluded.has(change.id)}
											disabled={undoing}
											onCheckedChange={(checked) =>
												setExcluded((old) => {
													const next = new Set(old);
													if (checked) next.delete(change.id);
													else next.add(change.id);
													return next;
												})
											}
										/>
									)}
									<ReplyChangeTitle change={change} workspaceId={workspaceId} />
								</div>
								<ReplyChangeDetails
									change={change}
									workspaceId={workspaceId}
									action={
										canUndo(change) && (
											<Button
												size="sm"
												variant="outline"
												disabled={undoing}
												aria-label={`Undo ${change.title}`}
												onClick={() => void undo([change])}
											>
												Undo
											</Button>
										)
									}
								/>
								{undone.has(change.id) ? (
									<Text as="p" role="caption" tone="success">
										Undone
									</Text>
								) : !canUndoReplyChange(change) ? (
									<Text as="p" role="caption" tone="secondary">
										{change.kind === "work"
											? "Cannot undo here. Open the task to review its history."
											: "Cannot undo from this reply."}
									</Text>
								) : null}
							</li>
						))}
					</ul>
					{undoable.length > 0 && (
						<div>
							<Button
								size="sm"
								variant="outline"
								disabled={undoing || !selected.length}
								onClick={() => void undo(selected)}
							>
								{undoing
									? "Undoing…"
									: selected.length === undoable.length
										? "Undo all from this reply"
										: `Undo selected (${selected.length})`}
							</Button>
						</div>
					)}
					<div aria-live="polite" role="status">
						{summary && (
							<Text role="caption" tone="secondary">
								{summary}
							</Text>
						)}
					</div>
				</section>
			)}
		</div>
	);
}
