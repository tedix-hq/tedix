/**
 * Live collaboration presence: who is in a room, where they are, and what they
 * have selected.
 *
 * Presence is CLIENT-AUTHORED LIVE STATE, never authorization. The Worker
 * verifies a principal once per socket and hands the room an opaque projection
 * (`CollabVerifiedIdentity`); the room overwrites `user` with it and allowlists
 * the only two client-authored fields that may be broadcast. That allowlist is
 * the trust boundary — email, raw principal IDs, tokens, and arbitrary
 * extension fields never reach a peer.
 *
 * POSITIONS ARE PLAIN OFFSETS, mapped through the change stream. A position is
 * a UTF-16 offset into one file, and it
 * stays correct the way every other position in this stack does: each replica
 * maps its stored peer positions across each `CodeChange` as it is applied
 * (`mapSelectionThroughChange`). No shared history is required, only the
 * ordered change stream every replica already receives.
 */
import type { CodeChange } from "./ot/code-change";
import type { TextChange } from "./ot/text-change";
import { asRecord } from "@tedix/api-contract/utils/is-record";

export const COLLAB_PRESENCE_HEADER = "X-Tedix-Collab-Presence";

export type CollabParticipantKind = "external_agent" | "human" | "tedi";
export type CollabParticipantRole =
	| "admin"
	| "build"
	| "member"
	| "operator"
	| "owner"
	| "use"
	| "viewer";

export interface CollabVerifiedIdentity {
	/** Opaque, tenant-bound key. Raw user, tedi, and Agent-Session IDs never leave the Worker. */
	key: string;
	displayName: string;
	kind: CollabParticipantKind;
	role: CollabParticipantRole;
	verified: true;
}

export interface CollabLocation {
	surface: "canvas";
	artifactKind?: "gadget" | "output";
	/** The artifact's own id, so a peer can open the same file, not just name it. */
	artifactId?: string;
	artifactLabel?: string;
	selectionLabel?: string;
	/**
	 * When this tab last saw something happen in the workspace chat, in
	 * milliseconds. Peers do not read it as a time: a change tells them to
	 * check for unread chat now, so nobody has to ask on a timer.
	 */
	chatAt?: number;
	decisionAt?: number;
}

/**
 * One peer's selection, as UTF-16 offsets into one file of the document.
 *
 * `anchor` is where the selection started and `head` is where the caret is, so
 * a collapsed caret has `anchor === head` and a backwards selection has
 * `head < anchor`. Both are offsets into the CURRENT text of `path` as the
 * publishing replica saw it; a receiving replica maps them forward through
 * every change it applies afterwards.
 */
export interface CollabSelection {
	path: string;
	anchor: number;
	head: number;
	/**
	 * Which coordinates `anchor` and `head` are in. Absent means UTF-16 offsets
	 * into the file text, as above. `"rich-text"` means positions in the rich
	 * document editor's tree (ProseMirror positions): they are NOT mapped through
	 * text changes, because the publisher re-sends its selection whenever its own
	 * editor maps it, and a JSON text offset says nothing about a tree position.
	 */
	space?: "rich-text";
}

export interface CollabParticipant extends CollabVerifiedIdentity {
	clientIds: number[];
	location: CollabLocation | null;
	selection: CollabSelection | null;
	/** Where this person is in their other tabs, when they have several. */
	otherSelections?: CollabSelection[];
	sessions: number;
	/** A different socket with the same verified identity as this tab. */
	isSelf?: true;
}

const KINDS = new Set<CollabParticipantKind>([
	"external_agent",
	"human",
	"tedi",
]);
const ROLES = new Set<CollabParticipantRole>([
	"admin",
	"build",
	"member",
	"operator",
	"owner",
	"use",
	"viewer",
]);

function shortString(value: unknown, max: number): string | null {
	if (typeof value !== "string") return null;
	const normalized = value.trim();
	return normalized !== "" && normalized.length <= max ? normalized : null;
}

export function parseCollabVerifiedIdentity(
	value: unknown,
): CollabVerifiedIdentity | null {
	const input = asRecord(value);
	if (!input || input.verified !== true) return null;
	const key = shortString(input.key, 80);
	const displayName = shortString(input.displayName, 100);
	const kind = input.kind;
	const role = input.role;
	if (
		!key ||
		!displayName ||
		typeof kind !== "string" ||
		!KINDS.has(kind as CollabParticipantKind) ||
		typeof role !== "string" ||
		!ROLES.has(role as CollabParticipantRole)
	) {
		return null;
	}
	return {
		key,
		displayName,
		kind: kind as CollabParticipantKind,
		role: role as CollabParticipantRole,
		verified: true,
	};
}

export function parseCollabPresenceHeader(
	value: string | null,
): CollabVerifiedIdentity | null {
	if (!value || value.length > 1_000) return null;
	try {
		return parseCollabVerifiedIdentity(JSON.parse(value));
	} catch {
		return null;
	}
}

function sanitizeLocation(value: unknown): CollabLocation | null {
	const input = asRecord(value);
	if (!input || input.surface !== "canvas") return null;
	const artifactKind =
		input.artifactKind === "gadget" || input.artifactKind === "output"
			? input.artifactKind
			: undefined;
	const artifactId = shortString(input.artifactId, 120) ?? undefined;
	const artifactLabel = shortString(input.artifactLabel, 120) ?? undefined;
	const selectionLabel = shortString(input.selectionLabel, 120) ?? undefined;
	const decisionAt = offset(input.decisionAt) ?? undefined;
	const chatAt = offset(input.chatAt) ?? undefined;
	return {
		surface: "canvas",
		...(artifactKind ? { artifactKind } : {}),
		...(artifactId ? { artifactId } : {}),
		...(artifactLabel ? { artifactLabel } : {}),
		...(selectionLabel ? { selectionLabel } : {}),
		...(chatAt ? { chatAt } : {}),
		...(decisionAt ? { decisionAt } : {}),
	};
}

/** Far above any real document path; mirrors `MAX_FILE_PATH_LENGTH` in `./ot/code-change-validation`. */
const MAX_SELECTION_PATH_LENGTH = 1024;

function offset(value: unknown): number | null {
	return Number.isSafeInteger(value) && (value as number) >= 0
		? (value as number)
		: null;
}

function sanitizeSelection(value: unknown): CollabSelection | null {
	const input = asRecord(value);
	if (!input) return null;
	const path = shortString(input.path, MAX_SELECTION_PATH_LENGTH);
	const anchor = offset(input.anchor);
	const head = offset(input.head);
	if (path === null || anchor === null || head === null) return null;
	return input.space === "rich-text"
		? { path, anchor, head, space: "rich-text" }
		: { path, anchor, head };
}

/**
 * Project one client-authored presence payload onto the only shape a peer may
 * see: the Worker-verified `user`, plus the two allowlisted client fields.
 *
 * THIS IS THE TRUST BOUNDARY, and it did not move at the OT cutover. The room
 * calls it on every presence frame before the frame reaches another socket, so
 * anything not named here is dropped rather than broadcast.
 */
export function sanitizeCollabPresenceState(
	value: unknown,
	identity: CollabVerifiedIdentity,
): Record<string, unknown> {
	const input = asRecord(value) ?? {};
	const location = sanitizeLocation(input.location);
	const selection = sanitizeSelection(input.selection);
	return {
		user: identity,
		...(location ? { location } : {}),
		...(selection ? { selection } : {}),
	};
}

/**
 * Map one stored selection across a change that has just been applied.
 *
 * A `"rich-text"` selection is returned unchanged: its publisher keeps it
 * current (see `CollabSelection.space`).
 *
 * Returns `null` when the selection cannot survive the change: the file was
 * replaced wholesale (`set`) or deleted (`remove`), so no offset in the old
 * text names a position in the new one. A caller drops that peer's caret rather
 * than rendering it somewhere arbitrary.
 */
export function mapSelectionThroughChange(
	selection: CollabSelection,
	change: CodeChange,
): CollabSelection | null {
	if (selection.space === "rich-text") return selection;
	for (const [path, fileChange] of change) {
		if (path !== selection.path) continue;
		if (!("edit" in fileChange)) return null;
		return {
			path,
			anchor: mapOffsetThroughTextChange(fileChange.edit, selection.anchor),
			head: mapOffsetThroughTextChange(fileChange.edit, selection.head),
		};
	}
	return selection;
}

/**
 * Map one UTF-16 offset across a `TextChange`.
 *
 * A `TextChange`'s sections tile the whole original text (see `./ot/code-change`),
 * so one left-to-right walk carries an offset from the before-text to the
 * after-text. An offset inside a replaced span is clamped into the replacement
 * rather than pushed past it, which keeps a caret where the user was typing
 * instead of jumping it to the end of a peer's paste.
 */
function mapOffsetThroughTextChange(
	change: TextChange,
	position: number,
): number {
	let oldOffset = 0;
	let newOffset = 0;
	for (const section of change) {
		if (typeof section === "number") {
			if (position <= oldOffset + section) {
				return newOffset + (position - oldOffset);
			}
			oldOffset += section;
			newOffset += section;
			continue;
		}
		const [deleted, ...inserted] = section;
		const insertedLength =
			inserted.length === 0 ? 0 : inserted.join("\n").length;
		if (position <= oldOffset + deleted) {
			return newOffset + Math.min(position - oldOffset, insertedLength);
		}
		oldOffset += deleted;
		newOffset += insertedLength;
	}
	// Past the end of the text the change described: clamp to the new end.
	return newOffset;
}

/** Collapse several tabs/processes for one verified principal into one roster row. */
export function collabParticipantsFromStates(
	states: ReadonlyMap<number, unknown>,
	localClientId?: number,
): CollabParticipant[] {
	const localIdentity =
		localClientId === undefined
			? null
			: parseCollabVerifiedIdentity(asRecord(states.get(localClientId))?.user);
	const participants = new Map<string, CollabParticipant>();
	for (const [clientId, rawState] of states) {
		if (clientId === localClientId) continue;
		const state = asRecord(rawState);
		const identity = parseCollabVerifiedIdentity(state?.user);
		if (!identity) continue;
		const location = sanitizeLocation(state?.location);
		const selection = sanitizeSelection(state?.selection);
		const current = participants.get(identity.key);
		if (current) {
			current.sessions += 1;
			current.clientIds.push(clientId);
			if (location) {
				const decisionAt = Math.max(
					current.location?.decisionAt ?? 0,
					location.decisionAt ?? 0,
				);
				current.location = decisionAt ? { ...location, decisionAt } : location;
			}
			if (selection) {
				if (current.selection)
					(current.otherSelections ??= []).push(current.selection);
				current.selection = selection;
			}
		} else {
			participants.set(identity.key, {
				...identity,
				clientIds: [clientId],
				location,
				selection,
				sessions: 1,
				...(identity.key === localIdentity?.key ? { isSelf: true } : {}),
			});
		}
	}
	return [...participants.values()].sort((left, right) =>
		left.displayName.localeCompare(right.displayName),
	);
}
