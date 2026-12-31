import { germanCopy } from "@/shared/os-copy-de";
import { Extension } from "@tiptap/core";
import type { Node as DocNode, Slice } from "@tiptap/pm/model";
import {
	Plugin,
	PluginKey,
	TextSelection,
	type Transaction,
} from "@tiptap/pm/state";
import { ReplaceStep } from "@tiptap/pm/transform";
import type { LivePerson } from "../collab/live-document";
import {
	blockOf,
	hasSuggestions,
	withoutThoseOf,
} from "@tedix/document-model/suggestion-marks";
import {
	decideSuggestions,
	plainSlice,
	suggestEdit,
	type Suggestion,
	suggestionsIn,
	suggestJoin,
	withoutDeleted,
} from "@tedix/document-model/suggestions";
import { personColor } from "@tedix/document-model/person-color";
import type { Editor } from "./doc-engine";
import { PHONE_WIDTH } from "./doc-layout";
import { editorIcon } from "./editor-icons";

export const DOC_SUGGEST_CSS = `
.tiptap ins.suggestInsert{color:var(--who);text-decoration:underline;text-decoration-thickness:1.5px;text-underline-offset:2px}
.tiptap del.suggestDelete{color:var(--who);text-decoration:line-through;opacity:.75}
.tiptap .suggestFormat{text-decoration:underline dotted 1.5px var(--who);text-underline-offset:3px}
.tiptap .suggest-on{background:color-mix(in srgb,var(--who) 16%,transparent)}
.tiptap [data-suggest]{position:relative}
.tiptap :is(p,h1,h2,h3,h4,pre)[data-suggest]::before{content:"";position:absolute;left:-10px;top:.25em;bottom:.25em;width:2px;border-radius:2px;background:var(--who)}
.tiptap :is(p,h1,h2,h3,h4,pre)[data-suggest~=delete]::before{background:repeating-linear-gradient(var(--who) 0 3px,transparent 3px 6px)}
.tiptap :is(p,h1,h2,h3,h4,pre)[data-suggest=format]::before{background:radial-gradient(circle,var(--who) 1px,transparent 1.2px) 0 0/2px 5px}
.tiptap li>p[data-suggest]::before{left:-1.75em}
.tiptap :is(td,th)[data-suggest]{box-shadow:inset 0 0 0 2px var(--who)}
.tiptap :is(td,th)[data-suggest~=delete]{box-shadow:none;outline:2px dashed var(--who);outline-offset:-2px;color:color-mix(in srgb,currentColor 50%,transparent)}
.tiptap :is(table,tr,img,hr,div,details)[data-suggest]{outline:2px solid var(--who);outline-offset:2px}
.tiptap :is(table,tr,img,hr,div,details)[data-suggest~=delete]{outline-style:dashed;opacity:.5}
.doc-suggest-count{font-size:12px;font-weight:600}
@media(max-width:${PHONE_WIDTH - 1}px){.doc-toolbar>.doc-suggest-count{order:-2}.doc-toolbar[data-suggested]>[aria-label^=Undo]{order:-1}}
.doc-toolbar .doc-suggest-mode{display:inline-flex;gap:5px;font-size:12.5px;font-weight:550}
.doc-suggestion{position:fixed;z-index:6;width:min(300px,calc(100vw - 16px));padding:10px;border:1px solid var(--edge);border-radius:10px;background:var(--card);box-shadow:0 6px 22px #0002;font-size:13px;line-height:1.45}
.doc-suggestion header{display:flex;align-items:baseline;gap:6px;font-weight:600}.doc-suggestion header::before{content:"";flex:none;width:8px;height:8px;border-radius:50%;background:var(--who)}.doc-suggestion header small{margin-left:auto;font-weight:400;color:var(--mut);white-space:nowrap}
.doc-suggestion p{margin:6px 0 9px;overflow-wrap:anywhere;max-height:8em;overflow-y:auto}.doc-suggestion b{font-weight:550}
.doc-suggestion div{display:flex;align-items:center;gap:4px}.doc-suggestion div:empty{display:none}
.doc-suggestion button{height:29px;padding:0 10px;border:0;border-radius:6px;background:var(--hov);cursor:pointer}.doc-suggestion button.yes{background:var(--pri);color:var(--tedix-on-primary,HighlightText)}
.doc-suggestion footer{display:flex;align-items:center;gap:2px;margin:9px -4px -4px;padding-top:7px;border-top:1px solid var(--line);font-size:12px;color:var(--mut)}.doc-suggestion footer button{background:none;padding:0 6px;color:var(--fg)}.doc-suggestion footer span{margin-right:auto;font-variant-numeric:tabular-nums}
@media(pointer:coarse){.doc-suggestion button{min-height:44px;padding:0 14px}}
@media print{.doc-suggestion{display:none}}`;

const decided = "suggestionDecided";

interface Suggesting {
	/** Who this person is to the others; known once the document is live. */
	me?: LivePerson;
	/** What they write becomes a suggestion. */
	on: boolean;
	/** This person may not change the text itself. */
	only?: boolean;
	/** An edit that cannot be suggested was not made. */
	refused?: () => void;
}
declare module "@tiptap/core" {
	interface Storage {
		suggesting: Suggesting;
	}
}

/** An automatic rule, such as "- " for a list, as the text that was typed. */
function typedText(tr: Transaction, plugins: readonly Plugin[]) {
	for (const plugin of plugins) {
		if (!(plugin.spec as { isInputRules?: boolean }).isInputRules) continue;
		const typed = tr.getMeta(plugin) as { text?: unknown } | undefined;
		if (typeof typed?.text === "string")
			return typed as { from: number; to: number; text: string };
	}
	return undefined;
}

/** The line that follows the one the caret is in, or null before a table or picture. */
function lineAfter(doc: DocNode, pos: number): number | null {
	let found: number | null = null;
	let done = false;
	doc.nodesBetween(pos, doc.content.size, (node, at) => {
		if (done || at < pos) return !done;
		if (node.isTextblock) found = at;
		done = node.isTextblock || node.isAtom;
		return !done;
	});
	return found;
}

/** Turns this person's edits into suggestions while they are suggesting. */
export const DocSuggesting = Extension.create<object, Suggesting>({
	name: "suggesting",
	priority: 10_000,
	addStorage: () => ({ on: false }),
	dispatchTransaction({ transaction, next }) {
		const { me, on, only, refused } = this.storage;
		const { state } = this.editor.view;
		if (
			only &&
			transaction.docChanged &&
			!transaction.getMeta("preventUpdate") &&
			(!on ||
				!me ||
				transaction.getMeta(decided) ||
				transaction.getMeta("history$"))
		) {
			// Undoing what someone accepted meanwhile would change the text.
			const rest = (doc: DocNode) => (me ? withoutThoseOf(doc, me.by) : doc);
			if (rest(transaction.doc).eq(rest(state.doc))) next(transaction);
			else refused?.();
			return;
		}
		if (
			!on ||
			!me ||
			!transaction.docChanged ||
			transaction.getMeta(decided) ||
			transaction.getMeta("history$") ||
			// Shown here, made elsewhere.
			transaction.getMeta("preventUpdate")
		)
			return next(transaction);
		const edit = suggestEdit(
			state,
			transaction,
			{ ...me, at: new Date().toISOString() },
			typedText(transaction, state.plugins),
		);
		if (edit) next(edit);
		else refused?.();
	},
	addProseMirrorPlugins() {
		const { storage } = this;
		return [
			new Plugin({
				key: new PluginKey("suggesting"),
				// The empty line the editor adds behind a heading or table at the end
				// would be text: it waits until that end is no longer a suggestion.
				filterTransaction(tr, { doc }) {
					const [step] = tr.steps;
					return !(
						doc.lastChild &&
						blockOf(doc.lastChild) &&
						!tr.selectionSet &&
						tr.steps.length === 1 &&
						step instanceof ReplaceStep &&
						step.from === doc.content.size &&
						tr.doc.lastChild!.eq(doc.type.schema.nodes.paragraph!.create())
					);
				},
				props: {
					transformCopied: withoutDeleted,
					transformPasted: (slice: Slice) => plainSlice(slice),
					handleKeyDown(view, event) {
						const { state } = view;
						const { selection, doc } = state;
						const back = event.key === "Backspace";
						if (
							!storage.on ||
							!storage.me ||
							!(back || event.key === "Delete") ||
							!(selection instanceof TextSelection) ||
							!selection.empty
						)
							return false;
						const { $head } = selection;
						if ($head.parentOffset !== (back ? 0 : $head.parent.content.size))
							return false;
						const line = back ? $head.before() : lineAfter(doc, $head.after());
						const join =
							line === null
								? null
								: suggestJoin(
										state,
										line,
										{ ...storage.me, at: new Date().toISOString() },
										!back,
									);
						if (!join) return false;
						view.dispatch(join.setMeta(decided, true));
						return true;
					},
				},
			}),
		];
	},
});

const quote = (text: string) => {
	const words = text
		.replace(/\uFFFC/g, "picture")
		.replace(/\s+/g, " ")
		.trim();
	return words.length > 160 ? `${words.slice(0, 160)}…` : words;
};
const PARTS: Record<string, string> = {
	table: "a table",
	tableRow: "a table row",
	tableCell: "a table column",
	image: "a picture",
	horizontalRule: "a divider",
	pageBreak: "a page break",
	tableOfContents: "a table of contents",
	workspaceFile: "a file",
	details: "a collapsible section",
};
/** What a suggestion does, as `[verb, quoted words]` pairs. */
export function describeSuggestion({
	added,
	removed,
	formatted,
	styles,
	moved,
}: Pick<Suggestion, "added" | "removed" | "formatted" | "styles" | "moved">): [
	string,
	string,
][] {
	const say = (verb: string, text: string): [string, string] => {
		const part = /^\n?\[(\w+)\]$/.exec(text)?.[1];
		if (part && PARTS[part]) return [`${verb} ${PARTS[part]}`, ""];
		const words = quote(text.replace(/\[(\w+)\]/g, " "));
		if (words) return [verb, words];
		return [`${verb} ${text.includes("\n") ? "a line break" : "a space"}`, ""];
	};
	const part = PARTS[/^\[(\w+)\]$/.exec(formatted)?.[1] ?? ""];
	const format: [string, string][] = styles.length
		? [
				part
					? [`Format ${part}`, ""]
					: ["Format", quote(formatted) || "an empty line"],
				[`as ${new Intl.ListFormat("en").format(styles)}`, ""],
			]
		: [];
	if (moved) return [["Move", quote(added)], ["here", ""], ...format];
	if (added && removed && quote(added) && quote(removed))
		return [say("Replace", removed), ["with", quote(added)], ...format];
	return [
		...format,
		...(removed ? [say("Delete", removed)] : []),
		...(added ? [say("Add", added)] : []),
	];
}

const MINUTE = 60_000;
const ago = (at: string) => {
	const minutes = Math.floor((Date.now() - Date.parse(at)) / MINUTE);
	if (!(minutes >= 1)) return "just now";
	const time = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
	return minutes < 60
		? time.format(-minutes, "minute")
		: minutes < 1440
			? time.format(-Math.floor(minutes / 60), "hour")
			: time.format(-Math.floor(minutes / 1440), "day");
};

/**
 * The Suggest switch, how many suggestions are open, and the card that shows
 * one of them with Accept and Refuse.
 */
export function mountDocSuggestions({
	editor,
	toolbar,
	page,
	only,
	say,
	turned,
}: {
	editor: Editor;
	toolbar: HTMLElement;
	page: HTMLElement;
	/** This person may suggest, not edit: the file is read-only until they do. */
	only: boolean;
	/** Suggesting was switched on or off. */
	turned: () => void;
	say: (text?: string, error?: boolean, actions?: [], brief?: boolean) => void;
}) {
	const { suggesting } = editor.storage;
	suggesting.only = only;
	const style = document.createElement("style");
	style.textContent = DOC_SUGGEST_CSS;
	document.head.append(style);
	const button = (label: string, action: () => void, className = "") => {
		const node = document.createElement("button");
		node.type = "button";
		node.textContent = label;
		node.className = className;
		node.onmousedown = (event) => event.preventDefault();
		node.onclick = action;
		return node;
	};
	const mode = button("", () => setOn(!suggesting.on), "doc-suggest-mode");
	const count = button("", () => step(1), "doc-suggest-count");
	count.hidden = true;
	count.setAttribute("aria-haspopup", "dialog");
	const pinned = toolbar.querySelector(".doc-pinned");
	const phone = innerWidth < PHONE_WIDTH;
	if (phone) pinned?.before(count, mode);
	else pinned?.prepend(count, mode);
	const card = document.createElement("div");
	card.className = "doc-suggestion";
	card.setAttribute("role", "dialog");
	card.setAttribute("aria-label", "Suggested change");
	card.hidden = true;
	page.parentElement!.append(card);
	let seen: DocNode | undefined;
	let list: Suggestion[] = [];
	/** The suggestion on the card. */
	let shown: Suggestion | undefined;

	function setOn(on: boolean) {
		suggesting.on = on;
		if (only) editor.setEditable(on, false);
		draw();
		turned();
		if (editor.isEditable) editor.commands.focus();
		if (on) say("Your changes are now suggestions others can accept.");
	}
	suggesting.refused = () =>
		say(
			only
				? "This can't be suggested yet. You can leave a comment instead."
				: "This can't be suggested yet. Switch off Suggesting to change it directly.",
		);

	function draw() {
		mode.innerHTML = editorIcon("suggest");
		mode.append(
			suggesting.on
				? germanCopy("Suggesting", "Vorschlagsmodus")
				: germanCopy("Suggest", "Vorschlagen"),
		);
		mode.title = suggesting.on
			? only
				? germanCopy(
						"Your changes are suggestions. Click to stop.",
						"Du schlägst Änderungen vor. Klicke hier, um den Vorschlagsmodus zu beenden.",
					)
				: germanCopy(
						"Your changes are suggestions. Click to edit directly.",
						"Du schlägst Änderungen vor. Klicke hier, um direkt zu bearbeiten.",
					)
			: germanCopy(
					"Suggest changes instead of making them",
					"Änderungen vorschlagen, statt sie direkt vorzunehmen",
				);
		mode.setAttribute("aria-pressed", String(suggesting.on));
		// A phone keeps the switch in view only while it is on.
		if (phone && suggesting.on !== (mode.parentElement === pinned)) {
			if (suggesting.on) pinned?.prepend(mode);
			else pinned?.before(mode);
		}
		mode.disabled = !suggesting.me || (!only && !editor.isEditable);
		mode.hidden = only && !suggesting.me;
		const note = only && toolbar.querySelector(".doc-readonly");
		if (note) note.textContent = suggesting.me ? "Can comment" : "Read only";
		const { doc } = editor.state;
		if (seen !== doc) {
			seen = doc;
			list = hasSuggestions(doc) ? suggestionsIn(doc) : [];
			count.hidden = !list.length;
			// On a phone the count and Undo then lead the toolbar. Undo stays there
			// after the last decision, which is when it is wanted.
			if (list.length) toolbar.dataset.suggested = "";
			count.textContent = `${list.length} ${list.length === 1 ? "suggestion" : "suggestions"}`;
			if (shown) {
				const { by, at, from } = shown;
				const now = list.find(
					(item) =>
						item.by === by &&
						item.at === at &&
						Math.abs(item.from - from) < 400,
				);
				if (now) show(now, false);
				else hide();
			}
		}
	}
	function hide() {
		shown = undefined;
		card.hidden = true;
	}
	function show(item: Suggestion, reveal: boolean) {
		shown = item;
		card.style.setProperty("--who", personColor(item.by));
		const head = document.createElement("header");
		const mine = item.by === suggesting.me?.by;
		head.append(mine ? "You" : item.name || "Someone");
		const time = document.createElement("small");
		time.textContent = ago(item.at);
		head.append(time);
		const text = document.createElement("p");
		for (const [verb, words] of describeSuggestion(item)) {
			text.append(text.childNodes.length ? ` ${verb} ` : `${verb} `);
			if (words) {
				const bold = document.createElement("b");
				bold.textContent = `“${words}”`;
				text.append(bold);
			}
		}
		const actions = document.createElement("div");
		if (only && editor.isEditable && mine)
			actions.append(button("Take back", () => decide(false, item)));
		else if (!only && editor.isEditable)
			actions.append(
				button("Accept", () => decide(true, item), "yes"),
				button("Refuse", () => decide(false, item)),
			);
		const foot = document.createElement("footer");
		const place = document.createElement("span");
		place.textContent = `${list.indexOf(item) + 1} of ${list.length}`;
		foot.append(place);
		if (list.length > 1) {
			const before = button("‹", () => step(-1));
			before.setAttribute("aria-label", "Previous suggestion");
			const after = button("›", () => step(1));
			after.setAttribute("aria-label", "Next suggestion");
			foot.append(before, after);
			if (!only && editor.isEditable)
				foot.append(
					button("Accept all", () => decide(true)),
					button("Refuse all", () => decide(false)),
				);
		}
		card.replaceChildren(head, text, actions, foot);
		card.hidden = false;
		put(item, reveal);
	}
	/** Put the card by its words; `reveal` brings them into view first. */
	function put(item: Suggestion, reveal: boolean) {
		try {
			const at = () =>
				editor.view.coordsAtPos(
					Math.min(item.from + 1, editor.state.doc.content.size),
				);
			let box = at();
			if (reveal && (box.top < 90 || box.bottom > innerHeight - 200)) {
				scrollBy(0, box.top - innerHeight * 0.3);
				box = at();
			}
			const below = box.bottom + 8;
			card.style.left = `${Math.max(8, Math.min(box.left, innerWidth - card.offsetWidth - 8))}px`;
			card.style.top = `${
				below + card.offsetHeight < innerHeight
					? below
					: Math.max(8, box.top - card.offsetHeight - 8)
			}px`;
		} catch {
			// No layout to measure yet.
		}
	}
	function step(by: 1 | -1) {
		if (!list.length) return hide();
		const { head } = editor.state.selection;
		const index = shown
			? list.indexOf(shown) + by
			: Math.max(
					0,
					list.findIndex((item) => item.to >= head),
				);
		show(list[(index + list.length) % list.length]!, true);
	}
	function decide(accept: boolean, item?: Suggestion) {
		const index = item ? list.indexOf(item) : 0;
		const all = list.length;
		editor.view.dispatch(
			decideSuggestions(
				editor.state.tr,
				accept,
				item ? [item] : undefined,
			).setMeta(decided, true),
		);
		hide();
		draw();
		if (!item)
			say(
				`${all} suggestions ${accept ? "accepted" : "refused"}.`,
				false,
				[],
				true,
			);
		else if (list.length) show(list[Math.min(index, list.length - 1)]!, true);
	}

	const click = (event: MouseEvent) => {
		const marked = (event.target as Element).closest?.(
			".suggestInsert,.suggestDelete,.suggestFormat,[data-suggest]",
		);
		if (!marked || !editor.view.dom.contains(marked)) return;
		const at = editor.view.posAtCoords({
			left: event.clientX,
			top: event.clientY,
		});
		if (!at || !editor.state.selection.empty) return;
		draw();
		const item =
			list.find(({ from, to }) => from <= at.pos && at.pos <= to) ??
			list.find(({ moved, cells = [] }) =>
				(moved ? [moved, ...cells] : cells).some(
					({ from, to }) => from <= at.pos && at.pos <= to,
				),
			) ??
			(at.inside >= 0
				? list.find(({ from, to }) => from <= at.inside && at.inside < to)
				: undefined);
		if (item) show(item, false);
	};
	const pointerdown = (event: PointerEvent) => {
		const target = event.target as Node;
		if (!card.contains(target) && !count.contains(target)) hide();
	};
	const keydown = (event: KeyboardEvent) => {
		if (card.hidden) return;
		if (event.key === "Escape") {
			hide();
			event.stopPropagation();
		} else if (!card.contains(event.target as Node) && event.key.length === 1)
			hide();
	};
	const scrolled = () => shown && put(shown, false);
	page.addEventListener("click", click);
	document.addEventListener("pointerdown", pointerdown, true);
	document.addEventListener("keydown", keydown, true);
	window.addEventListener("scroll", scrolled, { passive: true });
	editor.on("transaction", draw);
	draw();

	return {
		draw,
		stop() {
			page.removeEventListener("click", click);
			document.removeEventListener("pointerdown", pointerdown, true);
			document.removeEventListener("keydown", keydown, true);
			window.removeEventListener("scroll", scrolled);
			editor.off("transaction", draw);
			card.remove();
			mode.remove();
			count.remove();
			style.remove();
		},
	};
}
