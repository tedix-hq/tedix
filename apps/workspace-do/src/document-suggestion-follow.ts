import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import { boundedEventInput, type SqlEventLedger } from "./event-ledger";
import type { WorkspaceScope } from "./env";
import { openPreview, suggestedBy } from "./document-suggestions";
import type {
	StagedChanges,
	StagedOutputState,
	StagedRow,
} from "./staged-change-store";
import { workspaceLog } from "./log";

/** One person's save of a file, as it was before and as it is now. */
export interface DocumentSave {
	outputId: string;
	by: string;
	contents(): Promise<{
		before: OsOutputContent | null;
		after: OsOutputContent | null;
		/** The file as it is when the save is followed. */
		latest: OsOutputContent | null;
	}>;
}

interface Host {
	readonly staged: Pick<StagedChanges, "get" | "pendingOn" | "setState">;
	readonly events: Pick<SqlEventLedger, "append">;
	/** Where the card of a staged change was announced. */
	card(approvalId: string): { turn_id: string; step_id: string } | undefined;
	/** Closes the card the way its Accept button does; nothing is left to apply. */
	close(
		scope: WorkspaceScope,
		approvalId: string,
		by: string,
	): Promise<unknown>;
}

/**
 * Keeps the cards of suggested changes true to the document while people
 * decide in it: the preview shows what is still open, and the card closes
 * once nothing is. The document itself is left alone, so Undo there brings a
 * suggestion back and it can still be decided there.
 */
export function createDocumentSuggestionFollow(host: Host) {
	/** Saves are followed one at a time, in the order they landed. */
	let serial: Promise<void> = Promise.resolve();

	async function follow(
		scope: WorkspaceScope,
		save: DocumentSave,
		rows: StagedRow[],
	) {
		const { before, after, latest } = await save.contents();
		if (before?.kind !== "document" || after?.kind !== "document") return;
		const { suggestionChanges, hasOpenSuggestions } =
			await import("@tedix/document-model/saved");
		for (const { approval_id: approvalId } of rows) {
			const row = host.staged.get(approvalId);
			const by = suggestedBy(row);
			if (!row || row.status !== "pending" || !by) continue;
			const state = JSON.parse(row.state) as StagedOutputState;
			const changes = suggestionChanges(before, after, by);
			const back = new Set(changes.returned);
			const decided = state.decided ?? { accepted: [], refused: [] };
			state.decided = {
				accepted: [
					...decided.accepted.filter((words) => !back.has(words)),
					...changes.accepted,
				],
				refused: [
					...decided.refused.filter((words) => !back.has(words)),
					...changes.refused,
				],
				...(decided.unclear || changes.unclear ? { unclear: true } : {}),
			};
			if (!hasOpenSuggestions(after, by)) {
				host.staged.setState(approvalId, JSON.stringify(state));
				// Undo or the agent may have put some back since this save.
				if (latest?.kind === "document" && !hasOpenSuggestions(latest, by))
					await host.close(scope, approvalId, save.by);
				continue;
			}
			const diff = await openPreview(after, by);
			const preview = JSON.stringify(diff);
			const moved = preview !== state.preview;
			state.preview = preview;
			host.staged.setState(approvalId, JSON.stringify(state));
			if (moved) restage(row, diff);
		}
	}

	function restage(
		row: StagedRow,
		diff: Awaited<ReturnType<typeof openPreview>>,
	) {
		const card = host.card(row.approval_id);
		if (!card) return;
		host.events.append(row.conversation_id, {
			type: "approval.restaged",
			approvalId: row.approval_id,
			turnId: card.turn_id,
			stepId: card.step_id,
			title: row.title,
			input: boundedEventInput({
				title: (JSON.parse(row.state) as StagedOutputState).output.title,
				kind: "document",
				outputId: row.target_id,
			}),
			staged: {
				kind: "output",
				expiresAt: row.expires_at,
				suggested: true,
				diff,
			},
		});
	}

	return function documentSaved(
		scope: WorkspaceScope,
		save: DocumentSave,
	): Promise<void> {
		const rows = host.staged.pendingOn(save.outputId).filter(suggestedBy);
		if (!rows.length) return serial;
		serial = serial
			.then(() => follow(scope, save, rows))
			.catch((error: unknown) => {
				workspaceLog.warn("A chat card did not follow its document", {
					event: "workspace.suggestions_not_followed",
					error,
				});
			});
		return serial;
	};
}
