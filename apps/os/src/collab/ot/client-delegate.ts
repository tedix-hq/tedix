import type { CodeContent, FileChange } from "./code-change";
import type { CodeChangeSubmitResult } from "./ot-authority-types";
import type {
	CodeChangeRow,
	CodeChangeSubmission,
	StreamPosition,
} from "./wire";

/** A base snapshot: the content the row stream is replayed on top of, and where it sits. */
export interface OtBaseSnapshot {
	position: StreamPosition;
	content: CodeContent;
}

/** A remote content change to one file, for an open editor to apply as a remote transaction. */
export interface RemoteFileEvent {
	path: string;
	change: FileChange;
}

/**
 * Local edits are held when the authority's row window fills. Materialization normally keeps
 * the window well below its limit, so capacity means a server-side fault. The client keeps
 * the edits, retries the submission, and clears the state on acceptance. Commit cannot help:
 * while edits are unacknowledged there is no stream position to commit from.
 */
export interface OtBlockedState {
	code: "capacity";
	message: string;
}

/**
 * How the client reaches the world. Every callback may run from an async continuation,
 * and none may throw.
 */
export interface OtClientDelegate {
	/** Read the room's base snapshot and the stream position it reflects. */
	fetchBase(): Promise<OtBaseSnapshot>;

	/**
	 * Submit one change. The authority reports where it landed or why it was refused.
	 * The promise rejects only on transport failure.
	 */
	submit(submission: CodeChangeSubmission): Promise<CodeChangeSubmitResult>;

	/** True for transport-level failures a retry or reconnect is expected to cure. */
	isTransientError(error: unknown): boolean;

	/** Deliver rows and return an unsubscribe. A caller can also feed rows directly. */
	subscribe?(deliver: (rows: readonly CodeChangeRow[]) => void): () => void;

	/**
	 * Per-file deltas for open editors. An empty array is a coarse signal to reload from the
	 * client after a rebuild. Own echoes and remote changes with no visible effect emit nothing.
	 */
	onRemoteChange(events: RemoteFileEvent[]): void;

	/** Queued local edits were discarded after a hard rejection or unbridgeable generation change. */
	onLocalEditsDiscarded(): void;

	/** Whether unacknowledged local edits are stuck behind a failing submission. */
	onDirtyState(hasUnsyncedEdits: boolean): void;

	/**
	 * Whether the client holds edits the server has not agreed to, even on the happy path.
	 * The surface must disable Commit while true: no stream position describes the displayed
	 * content until both local buffers are acknowledged.
	 */
	onUnacknowledgedEdits(unacknowledged: boolean): void;

	/** A submission is blocked, or the block has cleared (`null`). */
	onBlocked(blocked: OtBlockedState | null): void;

	/** Unrecoverable failure; the surface should show an error. */
	onFatalError(error: unknown): void;
}
