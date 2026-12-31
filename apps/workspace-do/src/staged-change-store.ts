import type { OutputDetail } from "./data-port";
import type { StagedWorkDestination } from "@tedix/api-contract/schemas/workspace-work-chat";
import type { WorkspaceStorage } from "./runtime";
import { STAGED_SCHEMA } from "./staged-change-schema";

type StagedKind = "output" | "work" | "file_action";

export interface StagedRow {
	approval_id: string;
	conversation_id: string;
	kind: StagedKind;
	target_id: string;
	creates: number;
	title: string;
	base_revision: number | null;
	edits: number;
	state: string;
	depends_on: string | null;
	result_id: string | null;
	staged_at: string;
	expires_at: string;
	/** From the approval row. */
	status: string;
}

/** What a staged file shows to the conversation that staged it. */
export interface StagedOutputState {
	output: OutputDetail;
	taskResultVersion?: number;
	/** The change stands in the document itself, as suggestions by this key. */
	suggestedBy?: string;
	/** What the card shows of the suggestions still open, as last told. */
	preview?: string;
	/** What people did with the suggestions in the document itself. */
	decided?: DecidedInDocument;
}

export interface DecidedInDocument {
	accepted: string[];
	refused: string[];
	unclear?: boolean;
}

/** A staged Work call: the input as the agent asked. */
export interface StagedWorkState {
	method: "create" | "comment" | "accept";
	input: Record<string, unknown>;
	destination?: StagedWorkDestination;
}

const SELECT = `SELECT s.*, a.status AS status FROM staged_changes s JOIN approvals a ON a.approval_id = s.approval_id`;

export class StagedChanges {
	constructor(private readonly storage: WorkspaceStorage) {
		storage.run(STAGED_SCHEMA);
	}

	get(approvalId: string): StagedRow | undefined {
		return this.storage.exec<StagedRow>(
			`${SELECT} WHERE s.approval_id = ?`,
			approvalId,
		)[0];
	}

	/** Staged changes of a conversation still waiting for the person. */
	pending(conversationId: string): StagedRow[] {
		return this.storage.exec<StagedRow>(
			`${SELECT} WHERE s.conversation_id = ? AND a.status = 'pending' ORDER BY s.rowid ASC`,
			conversationId,
		);
	}

	/** What one turn staged and the person has not decided on yet. */
	pendingOfTurn(turnId: string): StagedRow[] {
		return this.storage.exec<StagedRow>(
			`${SELECT} WHERE a.turn_id = ? AND a.status = 'pending' ORDER BY s.rowid ASC`,
			turnId,
		);
	}

	/** The conversation's latest staged changes that no longer wait, oldest first. */
	decided(conversationId: string, limit: number): StagedRow[] {
		return this.storage
			.exec<StagedRow>(
				`${SELECT} WHERE s.conversation_id = ? AND a.status != 'pending' ORDER BY s.rowid DESC LIMIT ?`,
				conversationId,
				limit,
			)
			.reverse();
	}

	/** The waiting staged change of one file or Work Item in a conversation. */
	pendingFor(
		conversationId: string,
		targetId: string,
		kind: StagedKind,
	): StagedRow | undefined {
		return this.storage.exec<StagedRow>(
			`${SELECT} WHERE s.conversation_id = ? AND s.target_id = ? AND s.kind = ? AND a.status = 'pending' ORDER BY s.rowid ASC LIMIT 1`,
			conversationId,
			targetId,
			kind,
		)[0];
	}

	/** The staged change that creates `targetId`, whatever became of it. */
	creating(conversationId: string, targetId: string): StagedRow | undefined {
		return this.storage.exec<StagedRow>(
			`${SELECT} WHERE s.conversation_id = ? AND s.target_id = ? AND s.creates = 1 LIMIT 1`,
			conversationId,
			targetId,
		)[0];
	}

	/** Waiting changes that build on `approvalId`. */
	dependents(approvalId: string): StagedRow[] {
		return this.storage.exec<StagedRow>(
			`${SELECT} WHERE s.depends_on = ? AND a.status = 'pending' ORDER BY s.rowid ASC`,
			approvalId,
		);
	}

	/** Waiting changes of a conversation past their expiry. */
	expired(conversationId: string, now: string): StagedRow[] {
		return this.storage.exec<StagedRow>(
			`${SELECT} WHERE s.conversation_id = ? AND a.status = 'pending' AND s.expires_at <= ? ORDER BY s.rowid ASC`,
			conversationId,
			now,
		);
	}

	insert(row: Omit<StagedRow, "status" | "result_id">): void {
		this.storage.run(
			"INSERT INTO staged_changes (approval_id, conversation_id, kind, target_id, creates, title, base_revision, edits, state, depends_on, staged_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			row.approval_id,
			row.conversation_id,
			row.kind,
			row.target_id,
			row.creates,
			row.title,
			row.base_revision,
			row.edits,
			row.state,
			row.depends_on,
			row.staged_at,
			row.expires_at,
		);
	}

	/** One more edit to the same staged file: its state and expiry move on. */
	fold(
		approvalId: string,
		update: {
			title: string;
			state: string;
			expiresAt: string;
			baseRevision: number | null;
		},
	): void {
		this.storage.run(
			"UPDATE staged_changes SET title = ?, state = ?, edits = edits + 1, expires_at = ?, base_revision = ? WHERE approval_id = ?",
			update.title,
			update.state,
			update.expiresAt,
			update.baseRevision,
			approvalId,
		);
	}

	/** Waiting changes of one file, in any conversation. */
	pendingOn(targetId: string): StagedRow[] {
		return this.storage.exec<StagedRow>(
			`${SELECT} WHERE s.target_id = ? AND s.kind = 'output' AND s.creates = 0 AND a.status = 'pending' ORDER BY s.rowid ASC`,
			targetId,
		);
	}

	/** What moved in the document; the change and its expiry stay as they were. */
	setState(approvalId: string, state: string): void {
		this.storage.run(
			"UPDATE staged_changes SET state = ? WHERE approval_id = ?",
			state,
			approvalId,
		);
	}

	/** What an accepted create made: later changes and reads use its real id. */
	setResult(approvalId: string, resultId: string): void {
		this.storage.run(
			"UPDATE staged_changes SET result_id = ? WHERE approval_id = ?",
			resultId,
			approvalId,
		);
	}
}
