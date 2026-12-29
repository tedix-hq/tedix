import type { TextPassage } from "@tedix/api-contract/schemas/os-output-comments";
import {
	findPassage,
	PASSAGE_MAX,
	passageAt,
} from "@tedix/api-contract/utils/text-passage";
import type { Node } from "@tiptap/pm/model";
import { Plugin, PluginKey, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { DocClientBridge } from "./doc-client-types";
import type { Editor } from "./doc-engine";
import { editorIcon } from "./editor-icons";

/** What Tedix, which holds the comments, tells the editor about them. */
export interface DocCommentsState {
	canComment: boolean;
	threads: {
		id: string;
		passage: TextPassage;
		resolved: boolean;
	}[];
	/** The thread the person is looking at. */
	active: string | null;
	/** Changes when the editor should bring the active passage into view. */
	reveal: number;
	/** The person is writing a first comment on the passage they chose. */
	writing: boolean;
	open: boolean;
}

type Range = { from: number; to: number };
/** The passage being commented on, before its comment has an id. */
const NEW = "new";
/** Lets a paste, a merge or a section move finish before looking again. */
const FIND_AGAIN_MS = 300;
/** Where each passage is now, whoever is typing; `missing` ones are looked for. */
type Tracked = {
	places: Map<string, Range>;
	missing: Map<string, TextPassage>;
	marks: DecorationSet;
};
const key = new PluginKey<Tracked>("doc-comments");

export const DOC_COMMENTS_CSS = `
.doc-comment{background:color-mix(in srgb,#f5b400 24%,transparent);border-bottom:2px solid color-mix(in srgb,#d99a00 70%,transparent);cursor:pointer}
.doc-comment.on{background:color-mix(in srgb,#f5b400 48%,transparent)}
.doc-comment-add{position:fixed;z-index:6;display:inline-flex;align-items:center;gap:6px;min-height:34px;padding:0 12px;border:1px solid var(--edge);border-radius:8px;background:var(--card);color:var(--fg);box-shadow:0 6px 18px rgb(0 0 0/.16);font:inherit;font-size:13px;font-weight:550;cursor:pointer}
.doc-comment-add[hidden]{display:none}.doc-comment-add:hover{background:var(--hov)}
.doc-toolbar .doc-comments-button{display:inline-flex;align-items:center;justify-content:center;gap:3px;width:auto}
.doc-comments-count:empty{display:none}.doc-comments-count{font-size:11px;font-weight:600;font-variant-numeric:tabular-nums}
@media (pointer:coarse){.doc-comment-add{min-height:44px;padding:0 16px}}
@media print{.doc-comment{background:none;border:0}.doc-comment-add{display:none}}`;

/**
 * The document as the lines of text comments are kept against, with the place
 * of each line in the editor. It reads the same as `passageTextOf`.
 */
export function passageLines(doc: Node) {
	const lines: { at: number; pos: number; size: number }[] = [];
	const texts: string[] = [];
	let at = 0;
	doc.descendants((node, pos) => {
		if (!node.isTextblock) return true;
		texts.push(node.textBetween(0, node.content.size, "", "\uFFFC"));
		lines.push({ at, pos: pos + 1, size: node.content.size });
		at += node.content.size + 1;
		return false;
	});
	const toPos = (offset: number, end: boolean) => {
		const line = end
			? lines.findLast((item) => item.at < offset)
			: lines.find((item) => item.at + item.size > offset);
		return (
			line && line.pos + Math.min(line.size, Math.max(0, offset - line.at))
		);
	};
	const toOffset = (pos: number, end: boolean) => {
		const line = end
			? lines.findLast((item) => item.pos < pos)
			: lines.find((item) => item.pos + item.size > pos);
		return line && line.at + Math.min(line.size, Math.max(0, pos - line.pos));
	};
	return { text: texts.join("\n"), toPos, toOffset };
}

function passageOf(doc: Node, { from, to }: Range): TextPassage | null {
	const { text, toOffset } = passageLines(doc);
	const start = toOffset(from, false);
	const end = toOffset(to, true);
	if (start === undefined || end === undefined || end <= start) return null;
	return passageAt(text, start, end);
}

export function mountDocComments({
	bridge,
	editor,
	page,
	toolbar,
	say,
	reason,
}: {
	bridge: DocClientBridge;
	editor: Editor;
	page: HTMLElement;
	toolbar: HTMLElement;
	say: (text?: string, error?: boolean, actions?: [], brief?: boolean) => void;
	reason: (error: unknown, fallback: string) => string;
}) {
	let state: DocCommentsState | undefined;
	// Passages looked for in vain; from then on only the quick search is made.
	const gone = new Set<string>();
	let timer: ReturnType<typeof setTimeout> | undefined;
	let revealed = 0;
	let reported: string | undefined;
	let stopped = false;
	const style = document.createElement("style");
	style.textContent = DOC_COMMENTS_CSS;

	const call = <T>(action: string, args: Record<string, unknown> = {}) =>
		bridge.call<T>("doc.comments", { action, ...args });
	const send = (action: string, args?: Record<string, unknown>) =>
		void call(action, args).catch((error) =>
			say(reason(error, "Comments could not be opened."), true),
		);

	const drawn = (doc: Node, places: Tracked["places"]) => {
		const active = state?.active ?? (state?.writing ? NEW : null);
		const shown = new Set(
			state?.threads.flatMap(({ id, resolved }) =>
				resolved && id !== active ? [] : [id],
			),
		);
		if (state?.writing) shown.add(NEW);
		return DecorationSet.create(
			doc,
			[...places].flatMap(([id, { from, to }]) =>
				shown.has(id)
					? [
							Decoration.inline(from, to, {
								class: id === active ? "doc-comment on" : "doc-comment",
								"data-comment": id,
							}),
						]
					: [],
			),
		);
	};
	const tracked = () => key.getState(editor.state)!;
	const track = (places: Tracked["places"], missing: Tracked["missing"]) =>
		editor.view.dispatch(
			editor.state.tr
				.setMeta(key, { places, missing })
				.setMeta("addToHistory", false)
				.setMeta("preventUpdate", true),
		);
	/** Tells Tedix the order of the passages; one left out is gone. */
	const report = () => {
		if (!state?.threads.length) return;
		const { places } = tracked();
		const order = state.threads
			.flatMap(({ id }) => {
				const place = places.get(id);
				return place ? [{ id, from: place.from }] : [];
			})
			.sort((a, b) => a.from - b.from)
			.map(({ id }) => id);
		const next = order.join();
		if (next === reported) return;
		reported = next;
		void call("placed", { order }).catch(() => undefined);
	};
	/** Finds passages that are new here, or were deleted or moved. */
	const find = (keep?: Set<string>) => {
		clearTimeout(timer);
		timer = undefined;
		if (stopped || editor.isDestroyed) return;
		const known = tracked();
		const places = new Map(known.places);
		const missing = new Map(known.missing);
		if (keep) {
			for (const id of [...places.keys(), ...missing.keys()])
				if (!keep.has(id)) {
					places.delete(id);
					missing.delete(id);
				}
			for (const { id, passage } of state?.threads ?? [])
				if (!places.has(id) && !missing.has(id)) missing.set(id, passage);
		}
		if (missing.size) {
			const { text, toPos } = passageLines(editor.state.doc);
			for (const [id, passage] of missing) {
				const range = findPassage(text, passage, gone.has(id));
				const from = range && toPos(range.from, false);
				const to = range && toPos(range.to, true);
				if (from == null || to == null || to <= from) {
					gone.add(id);
					continue;
				}
				gone.delete(id);
				places.set(id, { from, to });
				missing.delete(id);
			}
		}
		track(places, missing);
		report();
	};
	/** Where the passages are after an edit, whoever made it. */
	const follow = (tr: Transaction, value: Tracked) => {
		const places = new Map<string, Range>();
		const missing = new Map(value.missing);
		for (const [id, place] of value.places) {
			const from = tr.mapping.map(place.from, 1);
			const to = tr.mapping.map(place.to, -1);
			if (to > from) {
				places.set(id, { from, to });
				continue;
			}
			// Deleted, or taken out to be put elsewhere: look for its last words.
			const passage = passageOf(tr.before, place);
			if (passage) missing.set(id, passage);
		}
		return { places, missing };
	};
	const plugin = new Plugin<Tracked>({
		key,
		state: {
			init: () => ({
				places: new Map(),
				missing: new Map(),
				marks: DecorationSet.empty,
			}),
			apply(tr, value) {
				const set = tr.getMeta(key) as Omit<Tracked, "marks"> | undefined;
				if (!set && !tr.docChanged) return value;
				if (!set && !value.places.size && !value.missing.size) return value;
				const next = set ?? follow(tr, value);
				return { ...next, marks: drawn(tr.doc, next.places) };
			},
		},
		props: {
			decorations: (current) => key.getState(current)?.marks,
			handleClick(_view, _pos, event) {
				const id = (event.target as Element | null)
					?.closest?.("[data-comment]")
					?.getAttribute("data-comment");
				if (id && id !== NEW && editor.state.selection.empty)
					send("focus", { threadId: id });
				return false;
			},
		},
		view: () => ({
			update(view, before) {
				if (view.state.doc === before.doc || !tracked().missing.size) return;
				clearTimeout(timer);
				timer = setTimeout(() => find(), FIND_AGAIN_MS);
			},
		}),
	});

	const add = document.createElement("button");
	add.type = "button";
	add.className = "doc-comment-add";
	add.hidden = true;
	add.innerHTML = editorIcon("comment");
	add.append("Comment");
	add.onmousedown = (event) => event.preventDefault();
	const start = () => {
		const { from, to, empty } = editor.state.selection;
		if (!state?.canComment) return;
		const passage = empty ? null : passageOf(editor.state.doc, { from, to });
		if (!passage?.text.trim())
			return say(
				"Select the text you want to comment on first.",
				false,
				[],
				true,
			);
		if (passage.text.length > PASSAGE_MAX)
			return say("Select a shorter passage to comment on.", false, [], true);
		const { places, missing } = tracked();
		track(new Map(places).set(NEW, { from, to }), missing);
		add.hidden = true;
		send("new", { passage });
	};
	add.onclick = start;
	/** The Comment button sits under the end of the selection. */
	const placeAdd = () => {
		const { selection } = editor.state;
		if (
			stopped ||
			!state?.canComment ||
			selection.empty ||
			!editor.view.hasFocus() ||
			!passageOf(editor.state.doc, selection)?.text.trim()
		) {
			add.hidden = true;
			return;
		}
		try {
			const end = editor.view.coordsAtPos(selection.to, -1);
			add.hidden = end.bottom < 48 || end.top > innerHeight;
			add.style.left = `${Math.max(8, Math.min(end.left, innerWidth - add.offsetWidth - 8))}px`;
			add.style.top = `${Math.min(end.bottom + 8, innerHeight - add.offsetHeight - 8)}px`;
		} catch {
			add.hidden = true;
		}
	};
	let frame = 0;
	const placeSoon = () => {
		frame ||= requestAnimationFrame(() => {
			frame = 0;
			placeAdd();
		});
	};
	// While the pointer is still selecting, the button would be in its way.
	let selecting = false;
	const pointerdown = (event: PointerEvent) => {
		if (add.contains(event.target as globalThis.Node)) return;
		selecting = page.contains(event.target as globalThis.Node);
		add.hidden = true;
	};
	const pointerup = () => {
		selecting = false;
		placeSoon();
	};
	const selectionChanged = () => {
		if (!selecting) placeSoon();
	};

	const toggle = document.createElement("button");
	toggle.type = "button";
	toggle.className = "doc-comments-button";
	toggle.title = "Comments";
	toggle.innerHTML = editorIcon("comment");
	const count = document.createElement("span");
	count.className = "doc-comments-count";
	toggle.append(count);
	toggle.onmousedown = (event) => event.preventDefault();
	toggle.onclick = () => send("toggle");

	const reveal = (id: string) => {
		const place = tracked().places.get(id);
		if (!place) return;
		try {
			// In the upper part, where the comments on a phone leave it in view.
			scrollTo({
				top:
					editor.view.coordsAtPos(place.from).top + scrollY - innerHeight * 0.2,
				behavior: matchMedia("(prefers-reduced-motion:reduce)").matches
					? "auto"
					: "smooth",
			});
		} catch {
			// No layout to measure yet.
		}
	};
	const receive = (next: DocCommentsState) => {
		const first = !state;
		state = next;
		const ids = new Set(next.threads.map(({ id }) => id));
		if (next.writing) ids.add(NEW);
		find(ids);
		if (first) {
			document.head.append(style);
			toolbar.querySelector(".doc-pinned")?.prepend(toggle);
			page.parentElement!.append(add);
		}
		const open = next.threads.filter(({ resolved }) => !resolved).length;
		count.textContent = open ? String(open) : "";
		toggle.setAttribute(
			"aria-label",
			open ? `Comments, ${open} open` : "Comments",
		);
		toggle.setAttribute("aria-pressed", String(next.open));
		if (next.reveal !== revealed) {
			revealed = next.reveal;
			const target = next.active ?? (next.writing ? NEW : null);
			if (target) reveal(target);
		}
	};
	const message = (event: MessageEvent) => {
		if (
			event.source === window.parent &&
			event.data?.jsonrpc === "2.0" &&
			event.data.method === "tedix/comments" &&
			Array.isArray(event.data.params?.threads)
		)
			receive(event.data.params as DocCommentsState);
	};
	editor.registerPlugin(plugin);
	editor.on("selectionUpdate", selectionChanged);
	editor.on("blur", selectionChanged);
	window.addEventListener("message", message);
	window.addEventListener("scroll", placeSoon, { passive: true });
	document.addEventListener("pointerdown", pointerdown, true);
	document.addEventListener("pointerup", pointerup, true);
	// A page that shows the document without comments, such as a public link,
	// does not know this call; the editor then has no comment controls.
	void call("ready").catch(() => undefined);

	return {
		start,
		get available() {
			return state?.canComment === true;
		},
		stop() {
			stopped = true;
			clearTimeout(timer);
			cancelAnimationFrame(frame);
			window.removeEventListener("message", message);
			window.removeEventListener("scroll", placeSoon);
			document.removeEventListener("pointerdown", pointerdown, true);
			document.removeEventListener("pointerup", pointerup, true);
			add.remove();
			toggle.remove();
			style.remove();
		},
	};
}
