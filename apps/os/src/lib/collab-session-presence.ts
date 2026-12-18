import type { CodeChange } from "@/collab/ot/code-change";
import {
	type CollabLocation,
	type CollabParticipant,
	type CollabSelection,
	collabParticipantsFromStates,
	mapSelectionThroughChange,
} from "@/collab/presence";
import type { CollabSocketTransport } from "./collab-socket-transport";

/** The room's memory-only roster needs to be refilled after hibernation. */
export const PRESENCE_REBROADCAST_MS = 15_000;

export class CollabSessionPresence {
	#peerId = 0;
	#peers = new Map<number, unknown>();
	#location: CollabLocation | null = null;
	#selection: CollabSelection | null = null;

	constructor(
		private readonly transport: CollabSocketTransport,
		private readonly onParticipants: (
			participants: CollabParticipant[],
		) => void,
	) {}

	setLocation(location: CollabLocation | null): void {
		this.#location = location;
		this.send();
	}

	setSelection(selection: CollabSelection | null): void {
		this.#selection = selection;
		this.send();
	}

	setPeerId(peerId: number): void {
		this.#peerId = peerId;
		this.send();
	}

	setPeers(peers: Iterable<readonly [number, unknown]>): void {
		this.#peers = new Map(peers);
		this.#publishParticipants();
	}

	clearPeers(): void {
		this.#peers.clear();
		this.onParticipants([]);
	}

	send(): void {
		this.transport.send({
			t: "presence",
			state: {
				...(this.#location ? { location: this.#location } : {}),
				...(this.#selection ? { selection: this.#selection } : {}),
			},
		});
	}

	/** Carry peer carets across a change that this replica has just applied. */
	mapSelections(change: CodeChange): void {
		let moved = false;
		for (const [peerId, state] of this.#peers) {
			const selection = selectionOf(state);
			if (!selection) continue;
			const mapped = mapSelectionThroughChange(selection, change);
			if (mapped === selection) continue;
			moved = true;
			const next = { ...(state as Record<string, unknown>) };
			if (mapped) next.selection = mapped;
			else delete next.selection;
			this.#peers.set(peerId, next);
		}
		if (moved) this.#publishParticipants();
	}

	#publishParticipants(): void {
		this.onParticipants(
			collabParticipantsFromStates(this.#peers, this.#peerId),
		);
	}
}

function selectionOf(state: unknown): CollabSelection | null {
	if (typeof state !== "object" || state === null) return null;
	const selection = (state as { selection?: unknown }).selection;
	if (typeof selection !== "object" || selection === null) return null;
	const candidate = selection as Partial<CollabSelection>;
	return typeof candidate.path === "string" &&
		typeof candidate.anchor === "number" &&
		typeof candidate.head === "number"
		? {
				path: candidate.path,
				anchor: candidate.anchor,
				head: candidate.head,
				...(candidate.space === "rich-text" ? { space: "rich-text" } : {}),
			}
		: null;
}
