import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import type { LiveSteps } from "../collab/live-document";
import type { DocClientBridge, DocumentContent } from "./doc-client-types";
import { LiveDocSync, type LiveStart } from "./doc-live";
import { createDocLiveTransport } from "./doc-live-transport";
import type { createDocSessionContent } from "./doc-session-content";
import type { DocSessionState, Draft, Saved } from "./doc-session";

/**
 * Other people's live changes are saved by the tab they were typed in. If
 * none reports a save in this long, this tab saves them too, so text shown
 * live is never left only in the room.
 */
const LIVE_UNSAVED_MS = 5000;
/** How soon a lost room is tried again, at first and at most. */
const LIVE_RETRY_MS = 1000,
	LIVE_RETRY_MAX_MS = 15_000;
/** After failing this often in a row, the tab compares copies from scratch. */
const LIVE_RETRIES = 3;

/** This tab's edits the room had not confirmed, as a kept draft holds them. */
export interface UnsentEdits {
	epoch: string;
	version: number;
	nodes: OsRichTextNode[];
	steps: LiveSteps["steps"];
}

export const revisionId = (value: Saved) =>
	typeof value.revision.id === "string" ? value.revision.id : null;

export function createDocSessionPresence({
	session,
	content: { check, nodesOf, docOf },
	bridge,
	slot,
	page,
	editable,
	controls,
	scheduleOutline,
	olderCopy,
	saveRemoteChanges,
	queueReconnect,
}: {
	session: DocSessionState;
	content: ReturnType<typeof createDocSessionContent>;
	bridge: DocClientBridge;
	slot: string;
	page: HTMLElement;
	editable: boolean;
	controls: () => void;
	scheduleOutline: () => void;
	olderCopy: (revision: number) => Promise<DocumentContent | undefined>;
	saveRemoteChanges: () => void;
	queueReconnect: (reconnect: () => Promise<void>) => void;
}) {
	// Live editing with others through the workspace room, when there is one.
	let live: LiveDocSync | undefined,
		// The room being joined: it already hears what the others do.
		joining: LiveDocSync | undefined,
		// Its join, so a connection notice meanwhile starts no second room.
		starting: Promise<void> | undefined,
		/** When the room was lost, or 0. */
		downSince = 0,
		failures = 0,
		unsavedTimer: ReturnType<typeof setTimeout> | undefined,
		retryTimer: typeof unsavedTimer;

	const transport = createDocLiveTransport(bridge, slot);
	const offer = () => {
		const { revision } = session.loaded!;
		return {
			revision: revision.revision,
			revisionId: revisionId(session.loaded!),
			nodes: nodesOf(check(revision.content)),
		};
	};

	/** Leave the room; the document stays on screen as it is. */
	function leave() {
		const room = live ?? joining;
		live = joining = undefined;
		downSince = 0;
		clearTimeout(unsavedTimer);
		clearTimeout(retryTimer);
		if (!room) return;
		room.stop();
		if (session.editor && !session.editor.isDestroyed)
			session.editor.unregisterPlugin(["collab", "own-text"]);
	}

	/**
	 * Join the workspace room for this document. Without a connected room,
	 * or for a document too large to share live, the editor saves as before
	 * and learns of other people's saves from change notices.
	 */
	function startLive(from: () => Promise<LiveStart>): Promise<void> {
		starting ??= joinLive(from).finally(() => {
			starting = undefined;
		});
		return starting;
	}
	async function joinLive(from: () => Promise<LiveStart>) {
		if (!editable || !session.loaded || !session.editor || session.destroyed)
			return;
		try {
			const start = await from();
			if (session.destroyed) return;
			joining = new LiveDocSync(
				{
					get state() {
						return session.editor!.state;
					},
					dispatch: (tr) => session.editor!.view.dispatch(tr),
					addPlugins: (plugins) => {
						for (const plugin of plugins)
							session.editor!.registerPlugin(plugin, (own, all) => [
								...all,
								own,
							]);
					},
					composing: () => !!session.editor?.view.composing,
				},
				transport,
				start,
				{ onShared, onRemote, onFailure },
			);
			const room = joining;
			await room.join(offer());
			if (!room.active) return;
			joining = undefined;
			live = room;
			onRemote();
		} catch {
			// No room: saving and change notices carry on as before.
			leave();
		}
	}
	/** Pick up a kept draft, or whatever is on screen, on top of the saved copy. */
	const opened = (retained: Draft | null) => async (): Promise<LiveStart> => {
		const saved = session.loaded!.revision;
		const unsent = retained?.unsent;
		if (unsent)
			return {
				doc: docOf(unsent.nodes),
				at: { epoch: unsent.epoch, version: unsent.version },
				unsent: unsent.steps,
			};
		const older =
			retained && retained.revision !== saved.revision
				? await olderCopy(retained.revision)
				: undefined;
		return { doc: check(older ?? saved.content) };
	};

	function onShared() {
		failures = 0;
		watchUnsaved();
	}
	function onRemote() {
		controls();
		scheduleOutline();
		watchUnsaved();
	}
	function watchUnsaved() {
		clearTimeout(unsavedTimer);
		unsavedTimer = setTimeout(() => {
			if (live && !session.dirty && live.savedVersion < live.confirmed.version)
				saveRemoteChanges();
		}, LIVE_UNSAVED_MS);
	}
	function onFailure() {
		if (!live) return;
		downSince ||= Date.now();
		clearTimeout(retryTimer);
		retryTimer = setTimeout(
			() => queueReconnect(reconnect),
			Math.min(LIVE_RETRY_MAX_MS, LIVE_RETRY_MS * 2 ** failures++),
		);
	}
	async function reconnect() {
		clearTimeout(retryTimer);
		const room = live;
		if (!room || !downSince || !session.loaded || session.destroyed) return;
		if (failures > LIVE_RETRIES && !session.editor!.view.composing) {
			// The room does not take these steps: work out new ones from the
			// difference between its last copy and the screen.
			failures = 0;
			const { doc, at } = room.draft;
			leave();
			return startLive(async () => ({ doc, at }));
		}
		try {
			await room.join(offer());
			if (live === room) downSince = 0;
		} catch {
			onFailure();
		}
	}
	const onLive = (params: Record<string, unknown>) => {
		if (params.t === "live.connection") {
			if (params.connected !== true) {
				if (live) downSince ||= Date.now();
			} else if (live) {
				if (downSince) queueReconnect(reconnect);
			} else if (session.loaded && session.available)
				void startLive(opened(null));
			return;
		}
		const room = live ?? joining;
		if (
			!room ||
			params.slot !== slot ||
			params.outputId !== session.loaded?.output.id
		)
			return;
		if (params.t === "live.steps")
			room.receive(params as unknown as Parameters<LiveDocSync["receive"]>[0]);
		else if (params.t === "live.stamp")
			room.stamped(params as Parameters<LiveDocSync["stamped"]>[0]);
		else if (params.t === "live.outside")
			room.outside(params as Parameters<LiveDocSync["outside"]>[0]);
		// Access to follow this file changed: stop sharing; saving decides the rest.
		else if (params.t === "live.closed") leave();
	};
	const composed = () => live?.resume();
	page.addEventListener("compositionend", composed);

	return {
		get live() {
			return live;
		},
		get connected() {
			return downSince ? undefined : live;
		},
		/** For how long the room has been gone. */
		get downFor() {
			return downSince ? Date.now() - downSince : 0;
		},
		/** The room's text with these edits is the screen. */
		get unsent(): UnsentEdits | undefined {
			if (!live) return undefined;
			const { doc, at, unsent } = live.draft;
			return { ...at!, nodes: nodesOf(doc), steps: unsent! };
		},
		/** Wait for a join in progress to finish. */
		joined: () => starting ?? Promise.resolve(),
		start: (retained: Draft | null) => startLive(opened(retained)),
		stamp: transport.stamp,
		onLive,
		leave,
		stop() {
			if (live) transport.leave();
			leave();
			page.removeEventListener("compositionend", composed);
		},
	};
}
