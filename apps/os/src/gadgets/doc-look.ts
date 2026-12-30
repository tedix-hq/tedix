import type { OsDocumentLook } from "@tedix/api-contract/schemas/os-output-document";
import {
	DOCUMENT_LETTER_CSS,
	documentLookCss,
	lookFooter,
} from "@tedix/api-contract/utils/os-document-look";
import {
	DOCUMENT_FIELD,
	documentFields,
	withDocumentLook,
} from "@tedix/api-contract/utils/os-document-template";
import type { Editor } from "@tiptap/core";
import {
	type EditorState,
	Plugin,
	PluginKey,
	TextSelection,
} from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { fileToStoredImage } from "../lib/image-downscale";
import { loadEditorFont } from "./editor-font";
import type { DocClientBridge, DocumentContent } from "./doc-client-types";
import { hexColor } from "./slides-inspector-fields";

const FONTS = [
	"Arial",
	"Georgia",
	"Times New Roman",
	"Verdana",
	"Inter",
	"Lato",
	"Merriweather",
	"Montserrat",
	"Open Sans",
	"Playfair Display",
	"Roboto",
	"Source Sans 3",
];
const INK = "#1a1a1a";

// A letterhead is made for white paper, also in the dark theme.
const css = `${DOCUMENT_LETTER_CSS}
.doc-page[data-look]{--bg:#fff;--fg:${INK};--mut:#6b6b6b;--card:#fff;--line:#1a1a1a14;--edge:#1a1a1a26;--hov:#1a1a1a0e;--act:#1a1a1a16;background:#fff;color:var(--fg);color-scheme:light;padding-top:44px;box-shadow:0 0 0 1px #0000000f}
.doc-page[data-landscape]{max-width:calc(980px + 2*clamp(20px,5.5vw,52px))}
.doc-page[data-look][data-look-editable] :is(.doc-letterhead,.doc-letterfoot){cursor:pointer}
.doc-page .doc-letterhead img{max-width:60%}
.doc-field{background:color-mix(in srgb,#f5c400 26%,transparent);border-radius:3px;box-shadow:0 0 0 1px color-mix(in srgb,#b98900 45%,transparent);padding:0 2px;cursor:pointer}.doc-field-code{font-size:0}
.doc-look{position:fixed;z-index:8;inset:0 0 0 auto;width:min(330px,100vw);margin:0;height:100%;max-height:none;padding:0 14px 28px;border:0;border-left:1px solid var(--line);background:var(--card);color:var(--fg);overflow:auto;box-shadow:-8px 0 26px #00000014}
.doc-look header{position:sticky;top:0;z-index:1;display:flex;align-items:center;justify-content:space-between;margin:0 -14px;padding:11px 14px;background:var(--card);border-bottom:1px solid var(--line)}
.doc-look :is(h2,h3){margin:0;font-size:14px;font-weight:600}.doc-look h3{margin:20px 0 8px}
.doc-look p{margin:0 0 8px;font-size:12px;line-height:1.45;color:var(--mut)}
.doc-look label{display:grid;gap:4px;margin:0 0 9px;font-size:12px;color:var(--mut)}
.doc-look :is(input,select,textarea){width:100%;min-width:0;padding:5px 8px;border:1px solid var(--edge);border-radius:6px;background:var(--bg);color:var(--fg);font-family:inherit;font-size:13px;line-height:1.4}
.doc-look input[type=color]{height:30px;padding:2px}.doc-look textarea{resize:vertical;min-height:66px}
.doc-look button{padding:5px 10px;border:1px solid var(--edge);border-radius:6px;background:var(--bg);cursor:pointer;font-size:13px}.doc-look button:hover{background:var(--hov)}.doc-look button:disabled{opacity:.5;cursor:default}
.doc-look-row{display:grid;grid-auto-flow:column;grid-auto-columns:minmax(0,1fr);gap:8px;align-items:end}.doc-look-row>button{margin-bottom:9px}
.doc-look .doc-look-check{display:flex;align-items:center;gap:6px;height:30px}.doc-look-check input{width:auto}
@media(min-width:1000px){main:has(>.doc-look[open]){padding-right:330px}}
@media(pointer:coarse){.doc-look :is(button,input,select){min-height:44px}}`;

interface Field {
	from: number;
	to: number;
	/** Where its name starts and ends; the rest is how it is written. */
	name: [from: number, to: number];
}

/**
 * Shows an empty field as its marked name. How it is written, `{{Total}}`,
 * stays in the text for agents and is never seen or edited: a click takes the
 * whole field, so typing replaces it.
 */
function fieldPlugin() {
	const key = new PluginKey<{ fields: Field[]; shown: DecorationSet }>(
		"doc-fields",
	);
	const draw = (doc: Editor["state"]["doc"]) => {
		const fields: Field[] = [];
		doc.descendants((node, pos) => {
			if (!node.isTextblock) return !node.isAtom;
			const text = node.textBetween(0, node.content.size, "\ufffc", "\ufffc");
			if (text.includes("{{") && text.length === node.content.size)
				for (const match of text.matchAll(DOCUMENT_FIELD)) {
					const from = pos + 1 + match.index;
					const start = from + match[0].indexOf(match[1]!, 2);
					fields.push({
						from,
						to: from + match[0].length,
						name: [start, start + match[1]!.length],
					});
				}
			return false;
		});
		return {
			fields,
			shown: DecorationSet.create(
				doc,
				fields.flatMap(({ from, to, name: [start, end] }) => [
					Decoration.inline(from, start, { class: "doc-field-code" }),
					Decoration.inline(start, end, {
						class: "doc-field",
						title: "Empty field. Click it and type.",
					}),
					Decoration.inline(end, to, { class: "doc-field-code" }),
				]),
			),
		};
	};
	const within = (state: EditorState, pos: number) =>
		key.getState(state)?.fields.find(({ from, to }) => from < pos && pos < to);
	const select = (state: EditorState, from: number, to = from) =>
		state.tr.setSelection(TextSelection.create(state.doc, from, to));
	return new Plugin({
		key,
		state: {
			init: (_config, state) => draw(state.doc),
			apply: (transaction, value) =>
				transaction.docChanged ? draw(transaction.doc) : value,
		},
		appendTransaction(transactions, _before, state) {
			const { selection } = state;
			// While a new field gets its name, each letter changes the text.
			if (
				!(selection instanceof TextSelection) ||
				transactions.some(({ docChanged }) => docChanged) ||
				!transactions.some(({ selectionSet }) => selectionSet)
			)
				return null;
			const first = within(state, selection.from);
			const last = within(state, selection.to);
			if (!first && !last) return null;
			const from = first?.from ?? selection.from;
			const to = last?.to ?? selection.to;
			return selection.anchor <= selection.head
				? select(state, from, to)
				: select(state, to, from);
		},
		props: {
			decorations: (state) => key.getState(state)?.shown,
			handleKeyDown(view, event) {
				const { state } = view;
				const { from, to, empty } = state.selection;
				const field = key
					.getState(state)
					?.fields.find((each) => each.from <= from && to <= each.to);
				if (!field || event.isComposing) return false;
				const [start, end] = field.name;
				const whole = from <= start && to >= end;
				if (
					event.key === "Enter" &&
					(whole || (from > field.from && to < field.to))
				) {
					view.dispatch(select(state, field.to));
					return true;
				}
				const left = event.key === "ArrowLeft";
				if (
					(left || event.key === "ArrowRight") &&
					!(event.shiftKey || event.metaKey || event.ctrlKey) &&
					(!empty || from === (left ? start : end))
				) {
					view.dispatch(select(state, left ? field.from : field.to));
					return true;
				}
				const back = event.key === "Backspace";
				if (!back && event.key !== "Delete") return false;
				// Taking one half of how it is written would leave the other behind.
				if (
					empty
						? back
							? from > field.from && (from >= field.to || end - start === 1)
							: from < field.to && (from <= field.from || end - start === 1)
						: whole
				) {
					view.dispatch(state.tr.delete(field.from, field.to).scrollIntoView());
					return true;
				}
				return false;
			},
			handleDOMEvents: {
				// Beside hidden text a browser can put a letter on its wrong side.
				beforeinput(view, event) {
					const { data, inputType, isComposing } = event as InputEvent;
					const { from, to } = view.state.selection;
					if (
						inputType !== "insertText" ||
						!data ||
						isComposing ||
						!view.editable ||
						!key
							.getState(view.state)
							?.fields.some((each) => each.from <= to && from <= each.to)
					)
						return false;
					event.preventDefault();
					const insert = () =>
						view.state.tr.insertText(data, from, to).scrollIntoView();
					if (
						!view.someProp("handleTextInput", (handle) =>
							handle(view, from, to, data, insert),
						)
					)
						view.dispatch(insert());
					return true;
				},
			},
		},
	});
}

/** Put a field at the caret, with its name selected to type over. */
export function insertDocumentField(editor: Editor, kind: "text" | "date") {
	const name = kind === "date" ? "Date" : "Field name";
	const at = editor.state.selection.from;
	editor
		.chain()
		.focus()
		.insertContent(`{{${name}${kind === "date" ? "|date" : ""}}}`)
		.setTextSelection({ from: at + 2, to: at + 2 + name.length })
		.run();
}

export function mountDocLook(options: {
	bridge: DocClientBridge;
	slot: string;
	page: HTMLElement;
	main: HTMLElement;
	editable: boolean;
	/** Looks and templates belong to the workspace, not to a share link. */
	workspace: boolean;
	draft: DocumentContent | undefined;
	editor: Editor | undefined;
	setDraft: (draft: DocumentContent) => void;
	changed: () => void;
	save: () => Promise<unknown>;
	say: (text: string, bad?: boolean) => void;
	reason: (error: unknown, fallback: string) => string;
}) {
	const { bridge, slot, page, main, editable, workspace, reason } = options;
	const style = document.createElement("style");
	const lookStyle = document.createElement("style");
	style.textContent = css;
	document.head.append(style, lookStyle);
	const head = document.createElement("header");
	head.className = "doc-letterhead";
	const picture = document.createElement("img");
	picture.alt = "";
	const address = document.createElement("div");
	const foot = document.createElement("footer");
	foot.className = "doc-letterfoot";
	const panel = document.createElement("dialog");
	panel.className = "doc-look";
	panel.setAttribute("aria-label", "Company look");
	main.append(panel);
	const images = new Map<string, Promise<string>>();
	let drawn: string | undefined;
	let marked: Editor | undefined;
	let panelLook: OsDocumentLook | undefined;

	const look = () => options.draft?.appearance?.look;
	const source = (src: string) => {
		if (!src.startsWith("tedix-asset:") && !src.startsWith("https:"))
			return Promise.resolve(src);
		let found = images.get(src);
		if (!found) {
			found = bridge
				.call<{ dataUrl: string }>("outputs.image", { slot, url: src })
				.then(({ dataUrl }) => dataUrl);
			images.set(src, found);
			found.catch(() => images.delete(src));
		}
		return found;
	};

	/** Show the look on the page. Cheap to call: it draws only what changed. */
	function show() {
		const { editor } = options;
		if (editor && marked !== editor) {
			marked = editor;
			// First, so that Enter and Backspace reach a field before the lists.
			editor.registerPlugin(fieldPlugin(), (plugin, others) => [
				plugin,
				...others,
			]);
		}
		const current = look();
		const text = JSON.stringify(current);
		if (drawn === text) return;
		drawn = text;
		page.toggleAttribute("data-look", !!current);
		page.toggleAttribute(
			"data-landscape",
			current?.orientation === "landscape",
		);
		page.toggleAttribute("data-look-editable", editable && workspace);
		lookStyle.textContent = documentLookCss(
			current,
			".doc-page[data-look][data-look] .tiptap",
		);
		if (current)
			lookStyle.textContent += documentLookCss(
				{ font: current.font, color: current.color },
				".doc-page[data-look] .doc-letterhead",
			);
		page.style.setProperty("--letter-line", current?.accentColor ?? "#c8c8c8");
		loadEditorFont(bridge, slot, current?.font);
		loadEditorFont(bridge, slot, current?.headingFont);
		const lines = current?.letterhead?.trim() ?? "";
		const logo = current?.logo;
		if (logo || lines) {
			head.dataset.logo = logo?.position ?? "none";
			address.textContent = lines;
			picture.style.width = `${logo?.width ?? 0}px`;
			head.replaceChildren(
				...(logo ? [picture] : []),
				...(lines ? [address] : []),
			);
			if (logo)
				void source(logo.src).then(
					(url) => {
						if (look()?.logo?.src === logo.src) picture.src = url;
					},
					() => picture.removeAttribute("src"),
				);
			if (page.firstChild !== head) page.prepend(head);
		} else head.remove();
		const columns = lookFooter(current);
		foot.replaceChildren(
			...columns.map((column) => {
				const node = document.createElement("div");
				node.textContent = column;
				return node;
			}),
		);
		if (columns.length) page.append(foot);
		else foot.remove();
		// Someone else changed it, or undo did: show the new values.
		if (panel.open && current !== panelLook) paintPanel();
	}

	function setLook(next: OsDocumentLook | undefined) {
		const { draft } = options;
		if (!draft || !editable) return;
		panelLook = next;
		options.setDraft(withDocumentLook(draft, next));
		show();
		options.changed();
	}
	const change = (part: Partial<OsDocumentLook>) => {
		const next = { ...look(), ...part };
		for (const key of Object.keys(next) as (keyof OsDocumentLook)[])
			if (next[key] === undefined || next[key] === "") delete next[key];
		setLook(Object.keys(next).length ? next : undefined);
	};

	const button = (parent: HTMLElement, text: string, run: () => void) => {
		const node = document.createElement("button");
		node.type = "button";
		node.textContent = text;
		node.onclick = run;
		parent.append(node);
		return node;
	};
	const heading = (text: string, help?: string) => {
		const node = document.createElement("h3");
		node.textContent = text;
		panel.append(node);
		if (help) {
			const line = document.createElement("p");
			line.textContent = help;
			panel.append(line);
		}
	};
	const row = () => {
		const node = document.createElement("div");
		node.className = "doc-look-row";
		panel.append(node);
		return node;
	};
	function field<T extends HTMLElement>(
		parent: HTMLElement,
		label: string,
		input: T,
	): T {
		const wrapper = document.createElement("label");
		wrapper.textContent = label;
		wrapper.append(input);
		parent.append(wrapper);
		return input;
	}
	const text = (
		parent: HTMLElement,
		label: string,
		value: string,
		set: (value: string) => void,
		config: { lines?: boolean; max: number; list?: string; hint?: string },
	) => {
		const input = field(
			parent,
			label,
			document.createElement(config.lines ? "textarea" : "input"),
		);
		input.value = value;
		input.maxLength = config.max;
		input.placeholder = config.hint ?? "";
		if (config.list) input.setAttribute("list", config.list);
		input.oninput = () => set(input.value);
		return input;
	};
	const number = (
		parent: HTMLElement,
		label: string,
		value: number | undefined,
		range: [number, number],
		set: (value: number | undefined) => void,
		usual?: number,
	) => {
		const input = field(parent, label, document.createElement("input"));
		input.type = "number";
		[input.min, input.max] = range.map(String) as [string, string];
		input.value = value === undefined ? "" : String(value);
		if (usual) input.placeholder = String(usual);
		// Half a number is not a size yet, so this waits until it is entered.
		input.onchange = () => {
			const entered = Number(input.value);
			if (!input.value) return set(undefined);
			const bounded = Math.min(range[1], Math.max(range[0], entered));
			input.value = String(bounded);
			set(bounded);
		};
	};
	const color = (
		parent: HTMLElement,
		label: string,
		key: "color" | "headingColor" | "accentColor",
		fallback: string,
	) => {
		const input = field(parent, label, document.createElement("input"));
		input.type = "color";
		input.value = hexColor(look()?.[key], fallback);
		input.oninput = () => change({ [key]: input.value });
	};
	const choose = (
		parent: HTMLElement,
		label: string,
		choices: [value: string, name: string][],
		value: string,
	) => {
		const input = field(parent, label, document.createElement("select"));
		for (const [id, name] of choices) {
			const option = document.createElement("option");
			option.value = id;
			option.textContent = name;
			input.append(option);
		}
		input.value = value;
		return input;
	};

	function chooseLogo() {
		const input = document.createElement("input");
		input.type = "file";
		// Word files take no other kind of picture.
		input.accept = "image/png,image/jpeg";
		input.onchange = async () => {
			const file = input.files?.[0];
			if (!file) return;
			try {
				const { reference } = await bridge.call<{ reference: string }>(
					"outputs.uploadImage",
					{ slot, dataUrl: await fileToStoredImage(file) },
				);
				const old = look()?.logo;
				change({
					logo: {
						width: old?.width ?? 140,
						position: old?.position ?? "left",
						src: reference,
					},
				});
				paintPanel();
			} catch (error) {
				options.say(reason(error, "Use a PNG or JPEG picture."), true);
			}
		};
		input.click();
	}

	function paintSaved() {
		heading(
			"Saved in this workspace",
			"Choose a look for this document. Its text stays as it is.",
		);
		const chooser = row();
		const saved = choose(chooser, "Saved look", [["", "Loading…"]], "");
		const use = button(chooser, "Use this look", () => {
			use.disabled = true;
			void bridge
				.call<OsDocumentLook>("doc.workspaceLook", {
					slot,
					action: "use",
					id: saved.value,
				})
				.then(
					(next) => {
						setLook(next);
						paintPanel();
					},
					(error) => {
						use.disabled = false;
						options.say(reason(error, "This look could not be used."), true);
					},
				);
		});
		use.disabled = true;
		saved.onchange = () => {
			use.disabled = !saved.value;
		};
		void bridge
			.call<{ id: string; title: string }[]>("doc.workspaceLook", {
				slot,
				action: "list",
			})
			.then(
				(rows) => {
					saved.replaceChildren(
						new Option(rows.length ? "Choose a look" : "None saved yet", ""),
						...rows.map(({ id, title }) => new Option(title, id)),
					);
				},
				() =>
					saved.replaceChildren(new Option("Looks could not be loaded", "")),
			);
		if (look())
			button(panel, "Remove the look", () => {
				setLook(undefined);
				paintPanel();
			});
	}

	function paintKeep(savedAs: "look" | "template") {
		const template = savedAs === "template";
		const fields = options.draft
			? documentFields({
					...options.draft,
					richText: options.editor!.getJSON() as DocumentContent["richText"],
				}).map(({ name }) => name)
			: [];
		heading(
			template ? "Save as a template" : "Save this look",
			template
				? fields.length
					? `New documents from it ask for: ${fields.join(", ")}.`
					: "Type / in the text and choose Field to add what a new document should ask for, such as the customer or the date."
				: "Everyone in this workspace can then use it for new documents.",
		);
		const line = row();
		const name = field(line, "Name", document.createElement("input"));
		name.maxLength = 120;
		name.placeholder = template ? "Offer" : "Our letterhead";
		const keep = button(line, template ? "Save template" : "Save look", () => {
			const title = name.value.trim();
			if (!title) return name.focus();
			keep.disabled = true;
			void options
				.save()
				.then(() =>
					bridge.call("doc.workspaceLook", {
						slot,
						action: "save",
						savedAs,
						title,
					}),
				)
				.then(
					() => {
						options.say(`Saved “${title}” in this workspace.`);
						if (!template) paintPanel();
						else name.value = "";
					},
					(error) => options.say(reason(error, "It could not be saved."), true),
				)
				.finally(() => {
					keep.disabled = false;
				});
		});
		keep.disabled = !template && !look();
	}

	function paintPanel() {
		const top = panel.scrollTop;
		const current = look();
		panelLook = current;
		panel.replaceChildren();
		const bar = document.createElement("header");
		const title = document.createElement("h2");
		title.textContent = "Company look";
		bar.append(title);
		button(bar, "Done", () => panel.close());
		panel.append(bar);
		paintSaved();

		heading("Letterhead", "At the top of the first page.");
		const logo = current?.logo;
		const logoRow = row();
		button(logoRow, logo ? "Replace logo" : "Add logo", chooseLogo);
		if (logo) {
			button(logoRow, "Remove logo", () => {
				change({ logo: undefined });
				paintPanel();
			});
			const place = row();
			const position = choose(
				place,
				"Logo position",
				[
					["left", "Left"],
					["center", "Center"],
					["right", "Right"],
				],
				logo.position,
			);
			position.onchange = () =>
				change({
					logo: {
						...look()!.logo!,
						position: position.value as typeof logo.position,
					},
				});
			number(place, "Logo width", logo.width, [24, 400], (width) =>
				change({
					logo: { ...look()!.logo!, width: Math.round(width ?? 140) },
				}),
			);
		}
		text(
			panel,
			"Name and address",
			current?.letterhead ?? "",
			(letterhead) =>
				change({ letterhead: letterhead.trim() ? letterhead : undefined }),
			{ lines: true, max: 600, hint: "One line each" },
		);

		heading("Footer", "At the bottom of every page, in three columns.");
		for (const [index, [label, hint]] of (
			[
				["Left", "Company and address"],
				["Middle", "Register, directors, tax number"],
				["Right", "Bank details"],
			] as const
		).entries())
			text(
				panel,
				label,
				current?.footer?.[index] ?? "",
				(value) => {
					const footer = [0, 1, 2].map((column) =>
						column === index ? value : (look()?.footer?.[column] ?? ""),
					);
					change({
						footer: footer.some((part) => part.trim()) ? footer : undefined,
					});
				},
				{ lines: true, max: 400, hint },
			);

		heading("Fonts and colors");
		const list = document.createElement("datalist");
		list.id = "doc-look-fonts";
		list.append(
			...FONTS.map((name) => {
				const option = document.createElement("option");
				option.value = name;
				return option;
			}),
		);
		panel.append(list);
		const font = (key: "font" | "headingFont", label: string) => {
			const input = text(panel, label, current?.[key] ?? "", () => undefined, {
				max: 120,
				list: list.id,
				hint: key === "font" ? "As in the document" : "Same as the text",
			});
			input.onchange = () => {
				const name = input.value.replace(/[^\p{L}\p{N} ,'"_-]/gu, "").trim();
				input.value = name;
				change({ [key]: name || undefined });
			};
		};
		font("font", "Font of the text");
		font("headingFont", "Font of the headings");
		const colors = row();
		color(colors, "Text", "color", INK);
		color(colors, "Headings", "headingColor", current?.color ?? INK);
		color(colors, "Links and lines", "accentColor", "#1267c4");

		heading("Sizes", "In points, as in Word.");
		number(
			row(),
			"Text",
			current?.size && current.size * 0.75,
			[7.5, 18],
			(size) => change({ size: size && size / 0.75 }),
			12,
		);
		for (const index of [0, 1, 2]) {
			const own = () => look()?.headings?.[index] ?? {};
			const set = (part: Partial<ReturnType<typeof own>>) =>
				change({
					headings: [0, 1, 2].map((level) => {
						const { size, bold, italic } = {
							...look()?.headings?.[level],
							...(level === index && part),
						};
						return {
							...(size && { size }),
							...(bold !== undefined && { bold }),
							...(italic !== undefined && { italic }),
						};
					}),
				});
			const line = row();
			const { size } = own();
			number(
				line,
				`Heading ${index + 1}`,
				size && size * 0.75,
				[7.5, 54],
				(points) => set({ size: points && points / 0.75 }),
				[22.5, 17, 14][index],
			);
			for (const [key, label, usual] of [
				["bold", "Bold", true],
				["italic", "Italic", false],
			] as const) {
				const wrapper = document.createElement("label");
				wrapper.className = "doc-look-check";
				const input = document.createElement("input");
				input.type = "checkbox";
				input.checked = own()[key] ?? usual;
				input.onchange = () => set({ [key]: input.checked });
				wrapper.append(input, label);
				input.setAttribute("aria-label", `Heading ${index + 1} ${key}`);
				line.append(wrapper);
			}
		}

		heading("Page", "For the whole document in print, PDF and Word.");
		const orientation = choose(
			panel,
			"Orientation",
			[
				["portrait", "Portrait"],
				["landscape", "Landscape"],
			],
			current?.orientation ?? "portrait",
		);
		orientation.onchange = () =>
			change({
				orientation:
					orientation.value === "landscape" ? "landscape" : "portrait",
			});
		heading("Page margins", "In millimeters.");
		const margins = row();
		for (const side of ["top", "right", "bottom", "left"] as const)
			number(
				margins,
				side[0]!.toUpperCase() + side.slice(1),
				current?.margins?.[side] ?? 20,
				[5, 60],
				(value) =>
					change({
						margins: {
							...{ top: 20, right: 20, bottom: 20, left: 20 },
							...look()?.margins,
							[side]: value ?? 20,
						},
					}),
			);
		paintKeep("look");
		paintKeep("template");
		panel.scrollTop = top;
	}

	function open(at?: "template") {
		if (!editable || !workspace || !options.draft) return;
		paintPanel();
		panel.show();
		if (at) [...panel.querySelectorAll("input")].at(-1)?.focus();
	}
	panel.addEventListener("keydown", (event) => {
		if (event.key !== "Escape") return;
		event.stopPropagation();
		panel.close();
	});
	for (const part of [head, foot]) part.onclick = () => open();

	return {
		show,
		open,
		canOpen: editable && workspace,
		stop() {
			style.remove();
			lookStyle.remove();
			panel.remove();
		},
	};
}
