import type { OsRichTextDocument } from "@tedix/api-contract/schemas/os-output-document";
import type {
	LiveNode,
	LiveRecovery,
} from "@tedix/api-contract/utils/live-document-types";
import type { DocClientBridge, DocumentContent } from "./doc-client-types";
import { LiveDocSync } from "./doc-live";
import { createDocLiveTransport } from "./doc-live-transport";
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
		liveTimer: ReturnType<typeof setTimeout> | undefined,
		// The room being joined: it already hears what the others do.
		joining: LiveDocSync | undefined,
		// The join in progress, so a connection notice during it starts no second room.
		starting: Promise<void> | undefined;

	const transport = createDocLiveTransport(bridge, slot);
	/**
	 * Put other people's blocks on screen, each changed only where it differs.
	 * Blocks are added and removed whole: comparing the text across blocks
	 * could leave the caret in a neighbouring line that starts the same way.
	 */
	function showBlocks(nodes: LiveNode[], origins?: number[]) {
		const next = check({
			...session.draft!,
			richText: { type: "doc", content: nodes } as OsRichTextDocument,
		});
		const { state, view } = session.editor!;
		const before = state.doc;
		const from =
			origins ??
			(before.childCount === next.childCount ? nodes.map((_, i) => i) : []);
		const kept = from.filter((index) => index >= 0);
		if (
			next.childCount !== from.length ||
			kept.length === 0 ||
			kept.some((index, i) => i > 0 && index <= kept[i - 1]!)
		)
			return show(next);
		const starts: number[] = [];
		before.forEach((_, offset) => void starts.push(offset));
		let tr = state.tr;
		// From the end, so earlier positions stay valid.
		let end = before.content.size;
		let old = before.childCount - 1;
		const removeAfter = (index: number) => {
			for (; old > index; old--) {
				end = starts[old]!;
				tr = tr.delete(end, end + before.child(old).nodeSize);
			}
		};
		for (let index = next.childCount - 1; index >= 0; index--) {
			const b = next.child(index);
			const source = from[index]!;
			if (source < 0) {
				// Blocks removed at this spot go once their neighbour is reached.
				tr = tr.insert(end, b);
				continue;
			}
			removeAfter(source);
			const a = before.child(source);
			const pos = starts[source]!;
			end = pos;
			old = source - 1;
			if (a.eq(b)) continue;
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
		removeAfter(-1);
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
	function startLive(retained: Draft | null): Promise<void> {
		starting ??= joinLive(retained).finally(() => {
			starting = undefined;
		});
		return starting;
	}
	async function joinLive(retained: Draft | null) {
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
			transport,
			{
				readRevision: async (revision) =>
					(await olderCopy(revision))?.richText?.content as
						| LiveNode[]
						| undefined,
				onJoined: () => {
					if (session.destroyed) return;
					live = sync;
					liveDown = false;
				},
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
		joining = sync;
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
			if (session.destroyed) sync.stop();
		} catch {
			// No room: saving and change notices carry on as before.
			sync.stop();
			if (live === sync) live = undefined;
		} finally {
			joining = undefined;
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
					() => {
						if (live) void live.restore(latest.id).then(saveRemoteChanges);
					},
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
		const room = live ?? joining;
		if (
			!room ||
			params.slot !== slot ||
			params.outputId !== session.loaded?.output.id
		)
			return;
		if (params.t === "live.changes")
			room.receive(params as Parameters<LiveDocSync["receive"]>[0]);
		else if (params.t === "live.stamp")
			room.stamped(params as Parameters<LiveDocSync["stamped"]>[0]);
		else if (params.t === "live.outside")
			room.outside(params as Parameters<LiveDocSync["outside"]>[0]);
		else if (params.t === "live.closed" && live) {
			// Access to follow this file changed: stop sharing; saving decides the rest.
			clearTimeout(liveTimer);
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
		/** Wait, at most `ms`, for a join in progress to finish. */
		async joined(ms: number) {
			if (!starting) return;
			let timer: ReturnType<typeof setTimeout> | undefined;
			await Promise.race([
				starting,
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, ms);
				}),
			]);
			clearTimeout(timer);
		},
		startLive,
		stamp: transport.stamp,
		onLive,
		stop() {
			if (live) {
				live.stop();
				transport.leave();
			}
			clearTimeout(liveTimer);
			page.removeEventListener("compositionend", composed);
		},
	};
}
