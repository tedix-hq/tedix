import type { OsCollaborationProposal } from "@tedix/api-contract/schemas/os-collaboration";
import type { StagedAppDraft } from "@tedix/api-contract/schemas/workspace-app-draft";
import type { useArchiveWithConfirmation } from "@/components/output-archive-confirmation";
import { osApi } from "@/lib/api";
import { errorMessage, isConflictError } from "@/lib/orpc-error";
import type { ChatApproval } from "@/lib/workspace-chat-state";

type Execution = NonNullable<ChatApproval["execution"]>;
type Change = NonNullable<Execution["change"]>;

type OutputChange = NonNullable<Execution["output"]> & { kind: "output" };
type AppRevisionChange = {
	kind: "app_revision";
	appId: string;
	beforeId: string;
	before: number;
	afterId: string;
	after: number;
};

export type ReplyChange = { id: string; title: string } & (
	| OutputChange
	| AppRevisionChange
	| { kind: "app_created"; appId: string }
	| {
			kind: "file_action";
			detail?: Extract<Change, { kind: "file_action" }>;
			reversible: boolean;
	  }
	| { kind: "folder"; folderChangeId: string; created: boolean }
	| Extract<Change, { kind: "work" | "outside" }>
);

export function appliedChanges(approvals: ChatApproval[]): ReplyChange[] {
	return approvals.flatMap((approval): ReplyChange[] => {
		const receipt = approval.execution;
		if (receipt?.status !== "applied") return [];
		const change = {
			id: approval.approvalId,
			title: approval.target?.title ?? approval.title,
		};
		if (receipt.undoFileAction || receipt.change?.kind === "file_action")
			return [
				{
					...change,
					kind: "file_action",
					reversible: receipt.undoFileAction === true,
					detail:
						receipt.change?.kind === "file_action" ? receipt.change : undefined,
				},
			];
		if (receipt.folderChange)
			return [
				{
					...change,
					kind: "folder",
					folderChangeId: receipt.folderChange.changeId,
					created: receipt.folderChange.created,
					title: receipt.folderChange.path,
				},
			];
		if (receipt.output)
			return [
				{
					...change,
					...receipt.output,
					kind: "output",
					title: receipt.output.title ?? change.title,
				},
			];
		if (receipt.app)
			return [
				{
					...change,
					kind: "app_created",
					title: receipt.app.name,
					appId: receipt.app.appId,
				},
			];
		if (receipt.change?.kind === "work")
			return [
				{
					...change,
					...receipt.change,
					title: receipt.change.title ?? change.title,
				},
			];
		return receipt.change?.kind === "outside"
			? [{ ...change, ...receipt.change }]
			: [];
	});
}

export function publishedAppChange(
	draft: StagedAppDraft,
	proposal: OsCollaborationProposal | undefined,
): ReplyChange[] {
	if (
		proposal?.status !== "merged" ||
		proposal.documentType !== "gadget" ||
		proposal.documentId !== draft.appId ||
		!proposal.resultRevisionId ||
		proposal.resultRevision === null
	)
		return [];
	return [
		{
			id: draft.proposalId,
			title: draft.name,
			kind: "app_revision",
			appId: draft.appId,
			before: proposal.baseRevision,
			beforeId: proposal.baseRevisionId,
			after: proposal.resultRevision,
			afterId: proposal.resultRevisionId,
		},
	];
}

export function canUndoReplyChange(change: ReplyChange) {
	return (
		change.kind === "output" ||
		change.kind === "app_revision" ||
		change.kind === "folder" ||
		(change.kind === "file_action" && change.reversible)
	);
}

/** Each adjacent set restores in one write, so an undo's new version never
 * blocks undoing another selected change on the same file. */
export function undoGroups(changes: ReplyChange[]): ReplyChange[][] {
	const groups: ReplyChange[][] = [];
	const pending = [...changes].reverse();
	while (pending.length) {
		const end = pending.findIndex(
			(change) => !pending.some((later) => precedes(change, later)),
		);
		const group = pending.splice(end, 1);
		let previous = pending.findIndex((change) => precedes(change, group[0]!));
		while (previous !== -1) {
			group.unshift(...pending.splice(previous, 1));
			previous = pending.findIndex((change) => precedes(change, group[0]!));
		}
		groups.push(group);
	}
	return groups;
}

function precedes(earlier: ReplyChange, later: ReplyChange) {
	if (earlier.kind === "output" && later.kind === "output")
		return (
			earlier.outputId === later.outputId &&
			earlier.revision + 1 === later.revision
		);
	if (earlier.kind === "app_revision" && later.kind === "app_revision")
		return (
			earlier.appId === later.appId &&
			earlier.afterId === later.beforeId &&
			earlier.after < later.after
		);
	return false;
}

/** A refusal describes why nothing was changed. */
export async function undoReplyChanges(
	group: ReplyChange[],
	workspaceId: string | undefined,
	archiveWithConfirmation: ReturnType<typeof useArchiveWithConfirmation>,
): Promise<string | undefined> {
	const first = group[0]!;
	const last = group[group.length - 1]!;
	try {
		if (last.kind === "file_action") {
			if (!workspaceId) return "the workspace is unavailable";
			const undone = await archiveWithConfirmation(
				last.title,
				(acknowledgeDependents) =>
					osApi.osWorkspaces.workspaces.undoFileAction({
						workspaceId,
						approvalId: last.id,
						acknowledgeDependents,
					}),
			);
			return undone ? undefined : "archiving was canceled";
		}
		if (last.kind === "folder") {
			if (!workspaceId) return "the workspace is unavailable";
			await osApi.osWorkspaces.workspaces.useLocalFolder({
				workspaceId,
				action: "undo",
				changeId: last.folderChangeId,
			});
			return;
		}
		if (first.kind === "app_revision" && last.kind === "app_revision") {
			if (!workspaceId) return "the workspace is unavailable";
			const { revisions } = await osApi.osAppRuntime.revisions({
				workspaceId,
				gadgetId: last.appId,
				limit: 1,
			});
			if (revisions[0]?.id !== last.afterId)
				return newerVersion(last.after, revisions[0]?.revision);
			await osApi.osAppRuntime.restoreRevision({
				workspaceId,
				gadgetId: last.appId,
				revisionId: first.beforeId,
				expectedRevisionId: last.afterId,
			});
			return;
		}
		if (first.kind !== "output" || last.kind !== "output")
			return "this change cannot be undone here";
		const { outputId, revision } = last;
		const current = await osApi.osWorkspaces.outputs.get({ outputId });
		if (current.output.status === "archived") return "it is archived";
		if (
			current.currentRevision.revision !== revision ||
			(last.revisionId && last.revisionId !== current.currentRevision.id)
		)
			return newerVersion(revision, current.currentRevision.revision);
		const expectedRevisionId = current.currentRevision.id;
		if (first.revision === 1) {
			const archived = await archiveWithConfirmation(
				current.output.title,
				(acknowledgeDependents) =>
					osApi.osWorkspaces.outputs.archive({
						outputId,
						expectedRevisionId,
						acknowledgeDependents,
					}),
			);
			return archived ? undefined : "archiving was canceled";
		}
		const earlier = first.revision - 1;
		const history = await osApi.osWorkspaces.outputs.history({
			outputId,
			revision: earlier,
		});
		const content = history.revisions.find(
			(item) => item.revision === earlier,
		)?.content;
		if (!content) return "the earlier version is not available";
		await osApi.osWorkspaces.outputs.revise({
			outputId,
			content,
			expectedRevisionId,
			note: "Undid an agent change from workspace chat",
		});
	} catch (error) {
		return isConflictError(error)
			? "it changed before undo could finish. Open the item to review its latest state"
			: errorMessage(error, "it could not be changed back");
	}
}

/** Saves in the chat that changes were undone, so a reload still says so. */
export async function keepUndone(
	workspaceId: string | undefined,
	changeIds: string[],
	/** Needed for an app draft, which has no approval to find the reply by. */
	turnId?: string,
): Promise<boolean> {
	if (!workspaceId) return false;
	try {
		const { recorded } =
			await osApi.osWorkspaces.workspaces.recordUndoneChanges({
				workspaceId,
				turnId,
				changeIds,
			});
		return recorded;
	} catch {
		return false;
	}
}

function newerVersion(saved: number, current: number | undefined) {
	return current === undefined
		? "its current version is unavailable"
		: `it changed again since this reply (saved version ${saved}; current version ${current}). Open the item to review it`;
}
