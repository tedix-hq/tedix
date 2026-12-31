import type { OsRichTextNode } from "@tedix/api-contract/schemas/os-output-document";
import { added } from "@tedix/document-model/steps";
import { Step } from "@tiptap/pm/transform";
import type { LiveSteps } from "../collab/live-document";
import type { DocClientBridge, DocumentContent } from "./doc-client-types";
import { LiveDocSync, type LiveStart } from "./doc-live";
import { createDocLiveTransport } from "./doc-live-transport";
import type { createDocSessionContent, DocNode } from "./doc-session-content";
import type { DocSessionState, Draft, Saved } from "./doc-session";

/**
 * Other people's live changes are saved by the tab they were typed in. If
 * none reports a save in this long, this tab saves them too, so text shown
 * live is never left only in the room.
 */
const LIVE_UNSAVED_MS = 5000;
/** Just joined: the tab they were typed in may be long gone. */
const LIVE_LEFT_UNSAVED_MS = 1500;
/** How soon a lost room is tried again, at first and at most. */
const LIVE_RETRY_MS = 1000,
	LIVE_RETRY_MAX_MS = 15_000;
/** After failing this often in a row, the tab compares copies from scratch. */
const LIVE_RETRIES = 3;

/** This tab's edits the room had not confirmed, as a kept draft holds them. */
export interface UnsentEdits {
	epoch: string;
	version: number;
	saving?: number;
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
	catchUp,
	mark,
	saveRemoteChanges,
	keepDraft,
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
	/** Read the newest saved file and go on from it; the screen stays. */
	catchUp: () => Promise<DocumentContent>;
	/** Show again whether the file is saved. */
	mark: () => void;
	saveRemoteChanges: () => void;
	/** Keep this tab's edits in the browser as they are now. */
	keepDraft: () => void;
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
		/**
		 * A room that could not be joined: this tab's edits by name, for the next
		 * try. The room may have some of them. Void once the file is read or
		 * saved without it.
		 */
		kept: { start: LiveStart; loaded: Saved; since: number } | undefined,
		unsavedTimer: ReturnType<typeof setTimeout> | undefined,
		retryTimer: typeof unsavedTimer;

	const transport = createDocLiveTransport(bridge, slot);
	const offer = () => {
		const { revision } = session.loaded!;
		return {
			revision: revision.revision,
			revisionId: revisionId(session.loaded!),
			nodes: nodesOf(check(revision.content)),
			suggestions: true as const,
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
		let start: LiveStart | undefined;
		try {
			start = await from();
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
			const same = await room.join(offer(), latest);
			if (!room.active) return;
			if (same !== true) {
				const { doc } = room.draft;
				leave();
				if (same) return joinLive(async () => same);
				// A live save can only commit immediately after its base. Use
				// that revision when the new room confirms the old save.
				if (start.revision && room.revision === start.revision + 1)
					return joinLive(() => fromFile(room.revision));
				return joinLive(() => afresh(doc, start!.revision));
			}
			joining = kept = undefined;
			failures = 0;
			live = room;
			// The draft kept until now does not name these edits. They go out next,
			// and a page reopened with that draft would add them a second time.
			keepDraft();
			session.editor.storage.suggesting.me = room.you;
			onRemote();
			watchUnsaved(LIVE_LEFT_UNSAVED_MS);
		} catch {
			// No room: saving and change notices carry on as before.
			const since = waiting()?.since ?? Date.now();
			const left = joining && {
				...joining.draft,
				revision: joining.revision || start?.revision,
			};
			leave();
			// A room this tab was never in has none of its edits.
			if (left?.at?.epoch && left.unsent?.length && session.loaded)
				kept = { start: left, loaded: session.loaded, since };
			// The connection may have come up while this try was failing.
			if (failures++ < LIVE_RETRIES)
				retryTimer = setTimeout(startAgain, LIVE_RETRY_MS * failures);
		}
	}
	/**
	 * Start from the file this tab last knew. All it shows beyond that counts
	 * as its own, also what another copy in a room had already taken.
	 */
	const fromFile = async (revision?: number): Promise<LiveStart> => {
		const saved = session.loaded!.revision;
		const older =
			revision && revision !== saved.revision
				? await olderCopy(revision)
				: undefined;
		return { doc: check(older ?? saved.content) };
	};
	/**
	 * The room started a new copy, which lacks text this tab got from the one
	 * before. The others bring theirs too, so only what no saved file has
	 * counts as this tab's own.
	 */
	const afresh = async (
		before: DocNode,
		revision?: number,
	): Promise<LiveStart> => {
		const saved = check(await catchUp());
		if (added(before, saved) !== null) return { doc: before };
		return added(saved, before) !== null ? { doc: saved } : fromFile(revision);
	};
	const latest = async () => {
		await catchUp();
		return offer();
	};
	const waiting = () => (kept?.loaded === session.loaded ? kept : undefined);
	/** Pick up a kept draft, or whatever is on screen, on top of the saved copy. */
	const opened = (retained: Draft | null) => async (): Promise<LiveStart> => {
		const again = waiting();
		if (again) return again.start;
		const unsent = retained?.unsent;
		if (unsent)
			return {
				doc: docOf(unsent.nodes),
				at: { epoch: unsent.epoch, version: unsent.version },
				saving: unsent.saving,
				unsent: unsent.steps,
				revision: retained.revision,
			};
		return fromFile(retained?.revision);
	};

	/**
	 * Try the room again. In turn with saving and with taking in a newer file:
	 * what that puts on screen during a join would count as typed here, and be
	 * added a second time.
	 */
	const startAgain = () =>
		queueReconnect(async () => {
			if (!live) await startLive(opened(null));
		});

	function onShared() {
		failures = 0;
		watchUnsaved();
	}
	function onRemote() {
		controls();
		scheduleOutline();
		watchUnsaved();
	}
	/** The room has text the saved file does not have yet. */
	const ahead = () => !!live && live.savedVersion < live.confirmed.version;
	function watchUnsaved(wait = LIVE_UNSAVED_MS) {
		mark();
		clearTimeout(unsavedTimer);
		unsavedTimer = setTimeout(() => {
			if (!session.dirty && ahead()) saveRemoteChanges();
		}, wait);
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
		let same: boolean | LiveStart;
		try {
			same = await room.join(offer(), latest);
		} catch {
			return onFailure();
		}
		if (live !== room) return;
		if (same !== true) {
			const { doc } = room.draft;
			const start = same;
			leave();
			return startLive(
				start ? async () => start : () => afresh(doc, room.revision),
			);
		}
		downSince = 0;
		keepDraft();
		if (failures > LIVE_RETRIES && !session.editor!.view.composing) {
			// The room does not take these steps: work out new ones from the
			// difference between its copy, which is up to date now, and the screen.
			failures = 0;
			const { doc, at } = room.draft;
			leave();
			return startLive(async () => ({ doc, at }));
		}
	}
	const onLive = (params: Record<string, unknown>) => {
		if (params.t === "live.connection") {
			if (params.connected !== true) {
				if (live) downSince ||= Date.now();
			} else if (live) {
				if (downSince) queueReconnect(reconnect);
			} else if (session.loaded && session.available) startAgain();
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
		else if (params.t === "live.stamp") {
			room.stamped(params as Parameters<LiveDocSync["stamped"]>[0]);
			mark();
		} else if (params.t === "live.outside")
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
		get ahead() {
			return ahead();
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
			const from = (live ?? joining)?.draft ?? waiting()?.start;
			if (!from?.at?.epoch) return undefined;
			const { doc, at, unsent } = from;
			return {
				...at!,
				saving: from.saving,
				nodes: nodesOf(doc),
				steps: unsent!,
			};
		},
		/**
		 * For how long edits have waited for a room that may have some of them,
		 * or undefined when there are none.
		 */
		get waitingFor() {
			const since = waiting()?.since;
			return since === undefined ? undefined : Date.now() - since;
		},
		/** Whether a saved file is the room's last known copy and only this tab's edits. */
		reached(saved: DocNode): boolean {
			const start = waiting()?.start;
			if (!start) return false;
			let { doc } = start;
			for (const { s } of start.unsent ?? []) {
				const next = Step.fromJSON(doc.type.schema, s).apply(doc).doc;
				if (!next) return false;
				doc = next;
				if (doc.eq(saved)) return true;
			}
			return false;
		},
		/** The file was saved without the room, which takes it in when back. */
		savedAlone() {
			leave();
			retryTimer = setTimeout(startAgain, LIVE_RETRY_MAX_MS);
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
