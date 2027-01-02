/**
 * The name of the live room everyone with a workspace open is connected to.
 * Tedix OS joins it for presence; the API posts change notices into it. Both
 * must build the same name, so it lives here.
 */
export function workspaceRoomName(scope: {
	tenantSlug: string;
	workspaceId: string;
}): string {
	return `${scope.tenantSlug}:${scope.workspaceId}:${workspaceRoomDocKey(scope.workspaceId)}`;
}

/** The document key of that room within its workspace. */
export function workspaceRoomDocKey(workspaceId: string): string {
	return `workspace:${workspaceId}`;
}

/** A document editor's room admits only people with edit access to that file. */
export function documentRoomDocKey(outputId: string): string {
	return `doc-live:${outputId}`;
}

export function documentRoomName(scope: {
	tenantSlug: string;
	workspaceId: string;
	outputId: string;
}): string {
	return `${scope.tenantSlug}:${scope.workspaceId}:${documentRoomDocKey(scope.outputId)}`;
}

export const WORKSPACE_SESSION_ACCESS_PATH =
	"/__internal/workspace-session-access";

/** Internal route on the room that tells its members a file has a new revision. */
export const WORKSPACE_ROOM_OUTPUT_REVISION_PATH =
	"/__internal/output-revision";

/** Internal route on the room that tells its members an app's own state changed. */
export const WORKSPACE_ROOM_APP_STATE_PATH = "/__internal/app-state";

/** Internal route on the room that tells its members a file's comments changed. */
export const WORKSPACE_ROOM_OUTPUT_COMMENTS_PATH =
	"/__internal/output-comments";

/** Whose comments changed. Nothing else is sent: a screen reads them as its own caller. */
export interface WorkspaceOutputCommentsNotice {
	outputId: string;
}

/** Internal route on every room that counts its rows naming a billing read. */
export const ROOM_BILLING_READ_COUNTS_PATH = "/__internal/billing-read-counts";

/** One-time clean-up of the document copies and records stored before `copy:`. */
export const ROOM_OLD_LIVE_RECORDS_PATH = "/__internal/old-live-records";

export interface RoomOldLiveRecordsRequest {
	delete?: boolean;
	/** Only these files; every file when absent. */
	outputIds?: string[];
	/** Per file, hashes of saved content an unsaved copy may be deleted for. */
	identical?: Record<string, string[]>;
}

export interface RoomOldLiveRecords {
	recoveryRecords: number;
	oldCopies: number;
	oldCopyKeys: number;
	/** Old copies whose version numbers show that everything was saved. */
	savedCopies: number;
	/** Old copies that may hold edits their saved file never got. */
	unsavedOldCopies: number;
	/** Old copies without a meta record that says either; always kept. */
	unreadableCopies: number;
	/** Keys under the old prefixes that fit neither kind; nothing is deleted then. */
	otherKeys: number;
	/**
	 * The unsaved copies and a hash of what each holds, null when it cannot be
	 * compared. Filled by a count; never document text.
	 */
	unsaved: { outputId: string; hash: string | null }[];
	/** What this call removed, and whether more is left to remove. */
	deletedKeys: number;
	deletedCopies: number;
	deletedUnsavedCopies: number;
	more: boolean;
}

/** Which app changed. The new state is not sent: a screen reads it as its own caller. */
export interface WorkspaceAppStateNotice {
	appId: string;
}

/** What a change notice carries: which file, and the revision it is at now. */
export interface WorkspaceOutputRevisionNotice {
	outputId: string;
	revisionId: string;
	revision: number;
	/**
	 * Set when a tab saved the room's own copy of the file: the room's change
	 * number (`seq`) that revision contains. Absent for every other save.
	 */
	liveSeq?: number;
}
