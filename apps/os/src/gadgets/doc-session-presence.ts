import type { OsRichTextDocument } from "@tedix/api-contract/schemas/os-output-document";
import type {
	LiveDocumentView,
	LiveNode,
	LiveOp,
	LiveOpResult,
	LiveRecovery,
} from "@tedix/api-contract/utils/live-document-types";
import type { DocClientBridge, DocumentContent } from "./doc-client-types";
import { LiveDocSync, type LiveTransport } from "./doc-live";
import type { createDocSessionCommands } from "./doc-session-commands";
import type { createDocSessionContent } from "./doc-session-content";
import type { DocSessionState, Draft, Saved } from "./doc-session";

/**
 * Other people's live changes are saved by the tab they were typed in. If
 * none reports a save in this long, this tab saves them too, so text shown
 * live is never left only in the room.
 */
const LIVE_UNSAVED_MS = 5000;

export const revisionId = (value: Saved) =>
	typeof value.revision.id === "string" ? value.revision.id : null;

export function createDocSessionPresence({
	session,
	content: { check, show },
	bridge,
	slot,
	page,
	editable,
	status,
	say,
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
	status: HTMLElement;
	say: ReturnType<typeof createDocSessionCommands>["say"];
	controls: () => void;
	scheduleOutline: () => void;
	olderCopy: (revision: number) => Promise<DocumentContent | undefined>;
	saveRemoteChanges: () => void;
	queueReconnect: (reconnect: () => Promise<void>) => void;
}) {
	// Live editing with others through the workspace room, when it is connected.
	let live: LiveDocSync | undefined,
		liveDown = false,
		liveTimer: ReturnType<typeof setTimeout> | undefined;

	const liveCall = <T>(action: string, input: Record<string, unknown> = {}) =>
		bridge.call<T>("outputs.live", { slot, action, ...input });
	const stamp: LiveTransport["stamp"] = (input) =>
		void liveCall("stamp", input).catch(() => undefined);
	/** Put other people's blocks on screen, each changed only where it differs. */
	function showBlocks(nodes: LiveNode[]) {
		const next = check({
			...session.draft!,
			richText: { type: "doc", content: nodes } as OsRichTextDocument,
		});
		const { state, view } = session.editor!;
		const before = state.doc;
		if (before.childCount !== next.childCount) return show(next);
		let tr = state.tr;
		// From the end, so earlier positions stay valid.
		for (let index = before.childCount - 1; index >= 0; index--) {
			const a = before.child(index);
			const b = next.child(index);
			if (a.eq(b)) continue;
			let pos = 0;
			for (let i = 0; i < index; i++) pos += before.child(i).nodeSize;
			if (a.type !== b.type || !a.sameMarkup(b)) {
				tr = tr.replaceWith(pos, pos + a.nodeSize, b);
				continue;
			}
			const start = a.content.findDiffStart(b.content);
			if (start === null) continue;
			let { a: endA, b: endB } = a.content.findDiffEnd(b.content)!;
			const overlap = start - Math.min(endA, endB);
			if (overlap > 0) {
				endA += overlap;
				endB += overlap;
			}
			tr = tr.replace(pos + 1 + start, pos + 1 + endA, b.slice(start, endB));
		}
		if (!tr.docChanged) return;
		view.dispatch(
			tr.setMeta("addToHistory", false).setMeta("preventUpdate", true),
		);
		session.draft = {
			...session.draft!,
			richText: session.editor!.getJSON() as OsRichTextDocument,
		};
		controls();
		scheduleOutline();
	}
	/**
	 * Join the workspace room for this document. Without a connected room,
	 * or for a document too large to share live, the editor saves as before
	 * and learns of other people's saves from change notices.
	 */
	async function startLive(retained: Draft | null) {
		if (!editable || !session.loaded || !session.editor || session.destroyed)
			return;
		const opened = session.loaded;
		const sync = new LiveDocSync(
			{
				read: () =>
					(session.editor!.getJSON() as OsRichTextDocument)
						.content as LiveNode[],
				write: showBlocks,
				composing: () => !!session.editor?.view.composing,
			},
			{
				join: (offer) => liveCall<LiveDocumentView>("join", { offer }),
				ops: (ops: LiveOp[]) =>
					liveCall<{ seq: number; results: LiveOpResult[] }>("ops", { ops }),
				stamp,
			},
			{
				readRevision: async (revision) =>
					(await olderCopy(revision))?.richText?.content as
						| LiveNode[]
						| undefined,
				onRecoveries: offerRecovery,
				onRemote: () => {
					clearTimeout(liveTimer);
					liveTimer = setTimeout(() => {
						if (live && live.savedSeq < live.seq && editable && !session.dirty)
							saveRemoteChanges();
					}, LIVE_UNSAVED_MS);
				},
				onFailure: () => {
					liveDown = true;
				},
			},
		);
		try {
			const draftNodes = retained
				? ((retained.content.richText?.content ?? []) as LiveNode[])
				: undefined;
			const draftBase =
				retained && retained.revision !== opened.revision.revision
					? ((await olderCopy(retained.revision))?.richText?.content as
							| LiveNode[]
							| undefined)
					: opened.revision.content.richText?.content;
			await sync.start(
				{
					revision: opened.revision.revision,
					revisionId: revisionId(opened),
					nodes: (opened.revision.content.richText?.content ??
						[]) as LiveNode[],
				},
				draftNodes
					? {
							base: (draftBase as LiveNode[] | undefined) ?? null,
							nodes: draftNodes,
						}
					: undefined,
			);
			if (session.destroyed) return sync.stop();
			live = sync;
			liveDown = false;
		} catch {
			// No room: saving and change notices carry on as before.
			sync.stop();
		}
	}
	async function reconnectLive() {
		if (!live || !session.loaded || session.destroyed) return;
		try {
			await live.reconnect({
				revision: session.loaded.revision.revision,
				revisionId: revisionId(session.loaded),
				nodes: [],
			});
			liveDown = false;
		} catch {
			liveDown = true;
		}
	}
	function offerRecovery(recoveries: LiveRecovery[]) {
		if (!editable || session.destroyed) return;
		const latest = recoveries.at(-1);
		if (!latest) {
			if (status.dataset.recovery) {
				delete status.dataset.recovery;
				say();
			}
			return;
		}
		say(
			latest.node
				? "Someone changed the same words at the same time. Their version is shown."
				: "A part you edited was deleted by someone else.",
			false,
			[
				[
					latest.node ? "Use the other version" : "Restore it",
					() => void live?.restore(latest.id),
				],
				["Dismiss", () => void live?.dismiss(latest.id)],
			],
		);
		status.dataset.recovery = latest.id;
	}
	const onLive = (params: Record<string, unknown>) => {
		if (params.t === "live.connection") {
			if (params.connected === true) {
				if (live && liveDown) queueReconnect(reconnectLive);
				else if (!live && session.loaded && session.available)
					void startLive(null);
			} else liveDown = true;
			return;
		}
		if (
			!live ||
			params.slot !== slot ||
			params.outputId !== session.loaded?.output.id
		)
			return;
		if (params.t === "live.changes")
			live.receive(params as Parameters<LiveDocSync["receive"]>[0]);
		else if (params.t === "live.stamp")
			live.stamped(params as Parameters<LiveDocSync["stamped"]>[0]);
		else if (params.t === "live.closed") {
			// Access to follow this file changed: stop sharing; saving decides the rest.
			live.stop();
			live = undefined;
		}
	};
	const composed = () => live?.resume();
	page.addEventListener("compositionend", composed);

	return {
		get live() {
			return live;
		},
		get connected() {
			return liveDown ? undefined : live;
		},
		startLive,
		stamp,
		onLive,
		stop() {
			if (live) {
				live.stop();
				void liveCall("leave").catch(() => undefined);
			}
			clearTimeout(liveTimer);
			page.removeEventListener("compositionend", composed);
		},
	};
}
