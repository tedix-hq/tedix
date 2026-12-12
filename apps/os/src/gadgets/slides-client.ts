import type {
	OsPresentationCanvasSlide,
	OsPresentationDeck,
	OsPresentationElement,
	OsPresentationElementType,
	OsPresentationLogo,
} from "@tedix/api-contract/schemas/os-output-content";
import {
	slideElementStyle,
	slideThemeFontFamily,
	slideArrowEndpoints,
	slideDeckLogo,
	slideElementBox,
	slideElementMarkup,
	type PresentationAppearance,
} from "@tedix/api-contract/utils/presentation-style";
import {
	alignSlideElements,
	applySlideElementAction,
	slideElementShortcut,
	type SlideAlignMode,
	type SlideElementAction,
} from "../lib/slide-element-actions";
import { ensureSlideFontLoaded } from "../lib/slide-fonts";
import { createSlideLinkedImages } from "../lib/slide-linked-images";
import { isLargeEmbeddedImage } from "@tedix/api-contract/utils/os-output-assets";
import { addedWordRanges } from "../lib/word-diff";
import { landedDelay, LANDED_SHOWN_MS } from "../lib/landed-changes";
import {
	OS_DECK_MAX_SLIDES,
	OS_EDITOR_UNDO_STEPS,
	OS_SLIDE_MAX_ELEMENTS,
	OS_SLIDE_MAX_TEXT_CHARS,
} from "@tedix/api-contract/utils/os-output-limits";
import {
	fileToSlideImageSource,
	slideImageFile,
} from "../lib/slide-image-upload";
import {
	duplicateCanvasSlide,
	newCanvasSlide,
	NEW_SLIDE_LAYOUTS,
	type NewSlideLayout,
	newSlideElement,
	reorderSlide,
	updateElementGeometry,
} from "./slides-engine";
import { SLIDES_CSS } from "./slides-style";
import { EDITOR_ICON_CSS, editorIcon, type EditorIcon } from "./editor-icons";
import {
	EDITOR_SAVE_STATUS,
	EDITOR_SAVE_STATUS_CSS,
} from "./editor-save-status";
import {
	createSlidesState,
	ELEMENT_NAMES,
	NO_TEXT,
	type CardPart,
	type Handle,
	type SlidesClientBridge,
	type SlidesContext,
} from "./slides-context";
import { createSlidesInspector, DECK_LOGO, hexColor } from "./slides-inspector";
import { createSlidesPointer, groupBox, groupShift } from "./slides-pointer";
import { createSlidesRail } from "./slides-rail";
import { createSlidesSync, EXPORTS, reason } from "./slides-sync";

type Context = {
	workspaceId: string;
	role: string;
	settings: { slot: string };
	grants: { slot: string; operations: string[] }[];
	appearance?: PresentationAppearance;
};
/** Points one bullet list holds, as the editor adds them. */
const MAX_BULLETS = 6;
/** Repeated nudges within this window undo as one step. */
const GROUP_MS = 800;
/** Zoom levels ⌘+ and ⌘− step through, as on-screen pixels per slide pixel. */
const ZOOM_STEPS = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];
const MAX_ZOOM = 4;
/** Font sizes ⌘⇧. and ⌘⇧, step through. */
const TYPE_SCALE = [
	10, 12, 14, 16, 17, 19, 22, 24, 28, 32, 36, 42, 48, 58, 64, 72, 84, 96, 120,
];
const HANDLES: Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
const INSERT_GROUPS: OsPresentationElementType[][] = [
	["text", "title", "subtitle", "bullet", "sectionLabel", "label", "tonePill"],
	["shape", "card", "box", "arrow", "divider"],
	["image", "svg", "logo"],
];
const ALIGN_GROUPS: ReadonlyArray<ReadonlyArray<[SlideAlignMode, string]>> = [
	[
		["left", "Align left"],
		["center", "Align centres"],
		["right", "Align right"],
	],
	[
		["top", "Align top"],
		["middle", "Align middles"],
		["bottom", "Align bottom"],
	],
	[
		["distribute-horizontal", "Distribute horizontally"],
		["distribute-vertical", "Distribute vertically"],
	],
];

const glyph = (path: string) =>
	`<svg viewBox="0 0 16 16" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${path}"/></svg>`;
const GLYPHS = {
	more: "M3.5 8h.01M8 8h.01M12.5 8h.01",
	format: "M2.5 5h5M11 5h2.5M2.5 11H5M8.5 11h5M9 3.5v3M6.5 9.5v3",
	addSlide: "M2.5 3.5h11v9h-11zM8 6v4M6 8h4",
	caret: "M5 6.5 8 9.5l3-3",
	insert: "M6.5 3v7M3 6.5h7M12 11l1.5 1.5L15 11",
	previous: "M10 3.5 5.5 8l4.5 4.5",
	next: "M6 3.5 10.5 8 6 12.5",
	close: "M4 4l8 8M12 4l-8 8",
};

export async function mountSlidesClient(
	root: HTMLElement,
	bridge: SlidesClientBridge,
) {
	const mac = /Mac|iPhone|iPad/.test(navigator.platform ?? "");
	const keys = (key: string, shift = false) =>
		mac ? `${shift ? "⇧" : ""}⌘${key}` : `Ctrl+${shift ? "Shift+" : ""}${key}`;
	const tool = (
		id: string,
		label: string,
		icon: string,
		shortcut = "",
		attrs = "",
	) =>
		`<button id="${id}" class="icon" title="${label}${shortcut ? ` (${shortcut})` : ""}" aria-label="${label}" ${attrs}>${icon}</button>`;
	const icon = (name: EditorIcon) => editorIcon(name);
	const divider = '<span class="bar-divider" aria-hidden="true"></span>';
	const style = document.createElement("style");
	style.textContent = EDITOR_ICON_CSS + SLIDES_CSS + EDITOR_SAVE_STATUS_CSS;
	document.head.append(style);
	root.innerHTML = `<main class="slides-app" aria-label="Slides gadget" data-loading>
<header class="slides-bar"><div class="slides-bar-left"><h1>Slides</h1>${EDITOR_SAVE_STATUS}</div>
<div class="slides-bar-tools" role="toolbar" aria-label="Slide tools">${tool("undo", "Undo", icon("undo"), keys("Z"))}${tool("redo", "Redo", icon("redo"), keys("Z", true))}${divider}${tool("add-slide", "New slide", glyph(GLYPHS.addSlide))}<span class="slides-menu-anchor">${tool("layouts", "New slide layout", glyph(GLYPHS.caret), "", 'aria-haspopup="menu" aria-expanded="false"')}<div class="slides-menu" id="layout-menu" role="menu" aria-label="New slide layout" hidden>${NEW_SLIDE_LAYOUTS.map(
		([layout, name]) =>
			`<button role="menuitem" data-layout="${layout}">${name}</button>`,
	).join(
		"",
	)}</div></span><span class="slides-menu-anchor">${tool("insert", "Insert", glyph(GLYPHS.insert), "", 'aria-haspopup="menu" aria-expanded="false"')}<div class="slides-menu" id="insert-menu" role="menu" aria-label="Insert" hidden><input type="search" class="slides-menu-search" placeholder="Search elements" aria-label="Search elements" autocomplete="off">${INSERT_GROUPS.map(
		(group) =>
			group
				.map(
					(type) =>
						`<button role="menuitem" data-insert="${type}">${ELEMENT_NAMES[type]}</button>`,
				)
				.join(""),
	).join(
		"<hr>",
	)}</div></span>${tool("upload", "Upload image", icon("image"))}${divider}${tool("duplicate-element", "Duplicate", icon("copy"), keys("D"))}${tool("delete-element", "Delete", icon("trash"), "Delete")}${tool("backward", "Send backward", icon("back"))}${tool("forward", "Bring forward", icon("front"))}<span class="slides-menu-anchor">${tool("align", "Align and distribute", icon("alignLeft"), "", 'aria-haspopup="menu" aria-expanded="false"')}<div class="slides-menu" id="align-menu" role="menu" aria-label="Align and distribute" hidden>${ALIGN_GROUPS.map(
		(group) =>
			group
				.map(
					([mode, label]) =>
						`<button role="menuitem" data-align="${mode}">${label}</button>`,
				)
				.join(""),
	).join("<hr>")}</div></span></div>
<div class="slides-bar-right"><span class="slides-counter" role="group" aria-label="Slide position"><button id="slide-previous" class="ghost" aria-label="Previous slide" title="Previous slide (←)">${glyph(GLYPHS.previous)}</button><span class="slides-menu-anchor"><button id="slide-count" class="ghost" aria-haspopup="menu" aria-expanded="false" title="Go to slide">1 / 1</button><div class="slides-menu" id="goto-menu" role="menu" aria-label="Go to slide" hidden></div></span><button id="slide-next" class="ghost" aria-label="Next slide" title="Next slide (→)">${glyph(GLYPHS.next)}</button></span><span class="slides-zoom" role="group" aria-label="Zoom"><button id="zoom-out" class="ghost" title="Zoom out (${keys("−")})" aria-label="Zoom out">−</button><button id="zoom-fit" class="ghost" title="Fit (${keys("0")})" aria-label="Zoom to fit">Fit</button><button id="zoom-in" class="ghost" title="Zoom in (${keys("+")})" aria-label="Zoom in">+</button></span><button id="mode" class="ghost" title="Edit (E)" aria-pressed="false" hidden>Edit</button><button id="format" class="ghost" title="Format (Enter)" aria-expanded="false" aria-controls="slides-inspector">${glyph(GLYPHS.format)} Format</button><button id="present" class="ghost primary">${icon("play")} Present</button><span class="slides-menu-anchor">${tool("more", "More", glyph(GLYPHS.more), "", 'aria-haspopup="menu" aria-expanded="false"')}<div class="slides-menu end" id="more-menu" role="menu" aria-label="More" hidden>${EXPORTS.map(
		([format, name]) =>
			`<button role="menuitem" data-export="${format}">Download as ${name}</button>`,
	).join(
		"",
	)}<hr><button role="menuitem" id="toggle-rail">Hide slide list</button><button role="menuitem" id="show-shortcuts">Keyboard shortcuts</button></div></span></div></header>
<div class="slides-updates" role="status" aria-live="polite"></div>
<div class="slides-layout"><aside class="slides-rail"><div class="slides-rail-search"><input type="search" id="slide-search" placeholder="Search slides" aria-label="Search slides" autocomplete="off"><span id="slide-matches" class="slides-sr" role="status" aria-live="polite"></span></div><nav aria-label="Slides"><div class="slides-skeleton"></div><div class="slides-skeleton"></div><div class="slides-skeleton"></div></nav></aside>
<section class="slides-workspace"><div class="slides-status" role="status" aria-live="polite"></div><div class="slides-canvas"><div class="slides-stage" tabindex="0" aria-label="Slide canvas" aria-describedby="slides-help"></div></div><p class="slides-sr" id="slides-help">Select an element to move or resize it. Double-click text to write. Arrow keys move the selected element; Shift moves by 10 pixels. Press Enter to format the selected element. Drop or paste an image onto the canvas.</p><label class="slides-notes"><span class="slides-sr">Speaker notes</span><textarea id="notes" maxlength="${OS_SLIDE_MAX_TEXT_CHARS}" placeholder="Speaker notes"></textarea></label></section>
<aside class="slides-inspector" id="slides-inspector" aria-label="Slide and element properties" data-open="false"><div class="slides-inspector-body"><div id="properties"></div><h2>Layers</h2><div id="layers"></div></div></aside></div>
<input type="file" id="image-file" accept="image/png,image/jpeg,image/webp,image/gif,image/svg+xml" hidden>
<section class="slides-shortcuts" id="shortcuts" role="dialog" aria-modal="true" aria-labelledby="shortcuts-title" tabindex="-1" hidden><div class="slides-shortcuts-card"><h2 id="shortcuts-title">Keyboard shortcuts</h2><dl>${[
		["Move between slides", "← → Space Page Up Page Down Home End"],
		["Insert an element", "/"],
		["Present", "F"],
		["Move the selected element", "Arrow keys, Shift for 10 pixels"],
		["Write in the selected text", "Double-click or F2"],
		["Format the selected element", "Enter"],
		["Larger or smaller text", `${keys(".", true)} ${keys(",", true)}`],
		[
			"Copy, cut, paste, duplicate",
			`${keys("C")} ${keys("X")} ${keys("V")} ${keys("D")}`,
		],
		["Delete the selected element", "Delete"],
		["Undo, redo", `${keys("Z")} ${keys("Z", true)}`],
		["Hide or show the slide list", keys("\\")],
		["Show these shortcuts", keys("/")],
		["Deselect, close", "Esc"],
	]
		.map(([what, key]) => `<dt>${what}</dt><dd>${key}</dd>`)
		.join(
			"",
		)}</dl><button type="button" id="close-shortcuts">Close</button></div></section>
<section id="presenter" hidden tabindex="-1" aria-label="Presentation"><div class="slides-present-stage"></div><div class="slides-present-pill" id="position" role="status" aria-live="polite"></div><div class="slides-present-controls">${tool("previous", "Previous slide", glyph(GLYPHS.previous), "←")}${tool("next", "Next slide", glyph(GLYPHS.next), "→")}${tool("exit", "Exit presentation", glyph(GLYPHS.close), "Esc")}</div></section></main>`;
	const find = <T extends HTMLElement = HTMLElement>(selector: string) =>
		root.querySelector<T>(selector)!;
	const button = (id: string) => find<HTMLButtonElement>(`#${id}`);
	const main = find(".slides-app"),
		stage = find(".slides-stage"),
		canvasArea = find(".slides-canvas"),
		nav = find("nav"),
		inspector = find(".slides-inspector"),
		properties = find("#properties"),
		layers = find("#layers"),
		presenter = find("#presenter"),
		presentStage = find(".slides-present-stage"),
		pill = find("#position"),
		notes = find<HTMLTextAreaElement>("#notes"),
		status = find(".slides-status"),
		saveStatus = find(".editor-save-status"),
		updates = find(".slides-updates");
	const guides = document.createElement("div");
	guides.className = "slides-guides";
	const gotoMenu = find("#goto-menu");
	const selbar = document.createElement("div");
	selbar.className = "slides-selbar";
	selbar.setAttribute("role", "toolbar");
	selbar.setAttribute("aria-label", "Selection actions");
	selbar.hidden = true;
	selbar.addEventListener("pointerdown", (event) => event.stopPropagation());
	selbar.addEventListener("dblclick", (event) => event.stopPropagation());
	const context = await bridge.call<Context>("context");
	const slot = context.settings?.slot;
	if (!slot || !context.workspaceId)
		throw new Error("Presentation slot is not configured");
	// The frame has no network: linked images and images stored with the file
	// are drawn from copies the host embeds. They are for display only and
	// never enter the presentation.
	const linked = createSlideLinkedImages(
		root,
		async (url) =>
			(await bridge.call<{ dataUrl: string }>("outputs.image", { slot, url }))
				.dataUrl,
	);
	/** Store an embedded image with the file; the deck names it by reference. */
	const storeImage = async (source: string) =>
		isLargeEmbeddedImage(source)
			? (
					await bridge.call<{ reference: string }>("outputs.uploadImage", {
						slot,
						dataUrl: source,
					})
				).reference
			: source;
	/** Apply a typed image source; a pasted embedded image is stored first. */
	const stored = (source: string, apply: (source: string) => void) => {
		if (!isLargeEmbeddedImage(source)) return apply(source);
		void storeImage(source).then(apply, (error) =>
			message(reason(error), true, 6000),
		);
	};
	// Someone invited through a link to edit: their page saves changes but
	// cannot store a new picture or build a PowerPoint or PDF file.
	const visitor = context.role === "edit";
	const editable =
		(context.role === "owner" ||
			context.role === "build" ||
			context.role === "edit") &&
		context.grants?.some(
			(grant) =>
				grant.slot === slot && grant.operations.includes("outputs.write"),
		);
	// Someone who can only look gets no editing tools, and a link visitor is
	// not offered what their page cannot do.
	find(".slides-bar-tools").hidden = find("#format").hidden = !editable;
	button("mode").hidden = !editable;
	find("#upload").hidden = visitor;
	for (const item of root.querySelectorAll<HTMLElement>("[data-export]"))
		item.hidden = visitor && item.dataset.export !== "outline";
	const state = createSlidesState();
	let groupAt = 0;
	/** On-screen pixels per slide pixel, or undefined to fit the slide. */
	let zoom: number | undefined;
	let wordsTimer: ReturnType<typeof setTimeout> | undefined;
	// What the stage currently shows, so a change repaints only
	// the nodes whose slide or element actually changed.
	const stageNodes = new Map<
		string,
		{ node: HTMLElement; element?: OsPresentationElement }
	>();
	let stageSlideId: string | undefined,
		stageSlide: OsPresentationCanvasSlide | undefined,
		stageTheme: OsPresentationDeck["theme"],
		stageLogo: OsPresentationLogo | undefined,
		stageBackground: HTMLElement | undefined,
		fresh = new Set<string>();
	let presentedId: string | undefined;
	let idleTimer: ReturnType<typeof setTimeout> | undefined,
		pillTimer: ReturnType<typeof setTimeout> | undefined;

	const stillMotion = () =>
		window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
	const canWrite = () =>
		!!editable && state.editMode && state.available && !state.loading;
	const active = () =>
		state.deck?.slides.find((slide) => slide.id === state.viewedId) ??
		state.deck?.slides.find(
			(slide) => slide.id === state.deck?.activeSlideId,
		) ??
		state.deck?.slides[0];
	/** The selected element when exactly one is selected. */
	const selected = () =>
		state.selection.size === 1
			? active()?.elements.find((element) => state.selection.has(element.id))
			: undefined;
	const selectedElements = () =>
		active()?.elements.filter((element) => state.selection.has(element.id)) ??
		[];
	const selectOnly = (id?: string) => {
		state.selection = new Set(id ? [id] : []);
	};
	const toggleSelected = (id: string) => {
		state.selection = new Set(state.selection);
		if (!state.selection.delete(id)) state.selection.add(id);
	};
	/** After the slide changed underneath: drop what no longer exists. */
	const keepSelection = () => {
		const ids = new Set(active()?.elements.map((element) => element.id));
		state.selection = new Set([...state.selection].filter((id) => ids.has(id)));
	};
	const adding = (event: MouseEvent | KeyboardEvent) =>
		event.shiftKey || event.metaKey || event.ctrlKey;

	function remember() {
		if (!state.deck) return;
		state.history.push(state.deck);
		if (state.history.length > OS_EDITOR_UNDO_STEPS) state.history.shift();
		state.future = [];
	}
	function updateSlide(next: OsPresentationCanvasSlide) {
		state.deck = {
			...state.deck!,
			slides: state.deck!.slides.map((slide) =>
				slide.id === next.id ? next : slide,
			),
		};
	}
	function updateElements(next: OsPresentationElement[]) {
		const slide = active();
		if (!slide) return;
		const byId = new Map(next.map((element) => [element.id, element]));
		updateSlide({
			...slide,
			elements: slide.elements.map(
				(element) => byId.get(element.id) ?? element,
			),
		});
	}
	function updateElement(next: OsPresentationElement) {
		updateElements([next]);
	}
	/**
	 * Apply one edit as one undo step. Edits that share a `together` name and
	 * follow each other closely (arrow-key nudges, dragging in a color picker)
	 * share a single step.
	 */
	function mutate(action: () => void, together = "") {
		if (!canWrite() || !state.deck) return;
		const now = Date.now();
		if (!together || together !== state.group || now - groupAt > GROUP_MS)
			remember();
		state.group = together;
		groupAt = now;
		action();
		changed();
		render();
	}
	function travel(from: OsPresentationDeck[], to: OsPresentationDeck[]) {
		if (!state.deck || !from.length || !canWrite()) return;
		commitText();
		to.push(state.deck);
		state.deck = from.pop()!;
		state.group = "";
		changed();
		render();
	}
	function elementAction(action: SlideElementAction) {
		const slide = active();
		if (!slide || !canWrite()) return;
		const result = applySlideElementAction(action, slide, [...state.selection]);
		if (!result?.slide) return;
		mutate(() => {
			updateSlide(result.slide!);
			state.selection = new Set(result.selectedIds);
			if (action === "paste" || action === "duplicate")
				fresh = new Set(result.selectedIds);
		});
	}
	const sameType = (
		slide: OsPresentationCanvasSlide,
		type: OsPresentationElementType,
	) => slide.elements.filter((element) => element.type === type).length;
	function addElement(element: OsPresentationElement) {
		mutate(() => {
			const slide = active()!;
			updateSlide({ ...slide, elements: [...slide.elements, element] });
			selectOnly(element.id);
			fresh = new Set([element.id]);
		});
	}
	function insertElement(type: OsPresentationElementType) {
		const slide = active();
		if (!slide || slide.elements.length >= OS_SLIDE_MAX_ELEMENTS) return;
		addElement(newSlideElement(type, sameType(slide, type)));
		// Ready for arrow keys and typing shortcuts straight away.
		stage.focus({ preventScroll: true });
	}
	function placeSlide(slide: OsPresentationCanvasSlide, after?: string) {
		mutate(() => {
			const slides = [...state.deck!.slides];
			const index = slides.findIndex((row) => row.id === after);
			slides.splice(index < 0 ? slides.length : index + 1, 0, slide);
			state.deck = { ...state.deck!, activeSlideId: slide.id, slides };
			state.viewedId = slide.id;
			selectOnly();
			state.lastNav = Date.now();
		});
	}
	function addSlide(layout?: NewSlideLayout) {
		if ((state.deck?.slides.length ?? 0) < OS_DECK_MAX_SLIDES)
			placeSlide(newCanvasSlide(layout), active()?.id);
	}
	function duplicateSlide(id: string) {
		const slide = state.deck?.slides.find((row) => row.id === id);
		if (slide && state.deck!.slides.length < OS_DECK_MAX_SLIDES)
			placeSlide(duplicateCanvasSlide(slide), id);
	}
	function deleteSlide(id: string) {
		const index =
			state.deck?.slides.findIndex((slide) => slide.id === id) ?? -1;
		if (index < 0) return;
		const current = active()?.id;
		mutate(() => {
			let slides = state.deck!.slides.filter((slide) => slide.id !== id);
			// A deck always keeps one slide: the last one gives way to a blank cover.
			if (!slides.length) slides = [newCanvasSlide("title")];
			if (current === id) {
				state.viewedId = slides[Math.min(index, slides.length - 1)]?.id;
				selectOnly();
				state.lastNav = Date.now();
			}
			state.deck = {
				...state.deck!,
				slides,
				activeSlideId:
					state.deck!.activeSlideId === id
						? (state.viewedId ?? slides[0]?.id ?? "empty-deck")
						: state.deck!.activeSlideId,
			};
		});
	}
	function moveSlide(id: string, to: number) {
		const from = state.deck?.slides.findIndex((slide) => slide.id === id) ?? -1;
		if (from < 0 || to === from || to < 0 || to >= state.deck!.slides.length)
			return;
		mutate(() => {
			state.deck = reorderSlide(state.deck!, from, to);
		});
	}
	function selectSlide(index: number, focus = false) {
		commitText();
		const slide = state.deck?.slides[index];
		if (!slide) return;
		state.viewedId = slide.id;
		selectOnly();
		state.lastNav = Date.now();
		render();
		if (focus) focusThumb(slide.id);
	}
	function commitNotes() {
		const slide = active();
		if (slide && canWrite() && notes.value !== (slide.notes ?? ""))
			mutate(() => updateSlide({ ...active()!, notes: notes.value }));
	}

	// ---- Painting ----

	function cssBox(node: HTMLElement, element: OsPresentationElement) {
		const next = slideElementStyle(
			element,
			"canvas",
			context.appearance,
			state.deck?.theme,
		) as Record<string, string | number | undefined>;
		const target = node.style as unknown as Record<string, string>;
		// Nodes are reused, so a value that went away has to be cleared.
		for (const key in next)
			target[key] = next[key] === undefined ? "" : String(next[key]);
		ensureSlideFontLoaded(slideThemeFontFamily(element, state.deck?.theme));
	}
	/** The deck logo this slide shows, if any. */
	const logoOf = (slide: OsPresentationCanvasSlide) =>
		slideDeckLogo(state.deck, state.deck?.slides.indexOf(slide) ?? 0);
	const elementLabel = (element: OsPresentationElement) =>
		`${ELEMENT_NAMES[element.type]}: ${(element.text || element.props?.title || "Visual").slice(0, 80)}`;
	/** Paint a whole slide from scratch: thumbnails and the presenter. */
	function paintCanvas(
		container: HTMLElement,
		slide: OsPresentationCanvasSlide | undefined,
	) {
		container.replaceChildren();
		container.style.background = slide?.background ?? "#ffffff";
		if (!slide) return;
		const background = document.createElement("div");
		background.className = "slides-background";
		linked.background(background, slide, context.appearance, logoOf(slide));
		container.append(background);
		for (const element of slide.elements) {
			const node = document.createElement("div");
			node.className = "slides-element";
			node.dataset.elementId = element.id;
			cssBox(node, element);
			linked.element(node, element, context.appearance);
			container.append(node);
		}
	}
	function restart(node: HTMLElement, name: string) {
		node.classList.remove(name);
		void node.offsetWidth;
		node.classList.add(name);
	}
	function stageNode(id: string) {
		const node = document.createElement("div");
		node.className = "slides-element";
		node.dataset.elementId = id;
		node.tabIndex = 0;
		node.setAttribute("role", "button");
		node.onpointerdown = (event) => beginPointer(event, id, null);
		node.ondblclick = (event) => beginText(id, partAt(event));
		node.onanimationend = () => node.classList.remove("fresh");
		node.onkeydown = (event) => {
			if (event.target !== node) return;
			if (event.key === "F2") {
				event.preventDefault();
				beginText(id);
			} else if (
				(event.key === "Enter" || event.key === " ") &&
				!(state.selection.size === 1 && state.selection.has(id))
			) {
				// Enter on the element that is already selected opens Format.
				event.preventDefault();
				event.stopPropagation();
				selectOnly(id);
				render();
			}
		};
		return node;
	}
	function addHandles(node: HTMLElement, element: OsPresentationElement) {
		// An arrow is moved by its two ends; everything else by its box.
		const arrow = element.type === "arrow";
		const ends = arrow ? slideArrowEndpoints(element) : undefined;
		const box = arrow ? slideElementBox(element) : element;
		for (const handle of arrow ? (["from", "to"] as const) : HANDLES) {
			const grip = document.createElement("button");
			grip.className = "slides-resize";
			grip.dataset.handle = handle;
			grip.tabIndex = -1;
			grip.setAttribute(
				"aria-label",
				handle === "from"
					? "Move arrow start"
					: handle === "to"
						? "Move arrow end"
						: "Resize element",
			);
			if (ends && (handle === "from" || handle === "to")) {
				grip.style.left = `${((ends[handle].x - box.x) / box.width) * 100}%`;
				grip.style.top = `${((ends[handle].y - box.y) / box.height) * 100}%`;
			}
			grip.disabled = !canWrite();
			grip.onpointerdown = (event) => beginPointer(event, element.id, handle);
			node.append(grip);
		}
	}
	/** Bring the stage in line with the current slide, touching only what changed. */
	function renderStage() {
		const slide = active();
		if (!slide || slide.id !== stageSlideId) {
			const switched = !!slide && stageSlideId !== undefined;
			stageNodes.clear();
			stage.replaceChildren();
			stageBackground = undefined;
			stageSlide = undefined;
			stageSlideId = slide?.id;
			if (switched) restart(stage, "switching");
		}
		stage.style.background = slide?.background ?? "#ffffff";
		if (!slide) {
			if (!state.available) return;
			const blank = document.createElement("div");
			blank.className = "slides-empty";
			blank.textContent = "Add a slide to begin your presentation.";
			stage.append(blank);
			return;
		}
		if (!stageBackground) {
			stageBackground = document.createElement("div");
			stageBackground.className = "slides-background";
			stage.append(stageBackground, guides, selbar);
		}
		if (stageSlide !== slide || stageLogo !== logoOf(slide)) {
			stageLogo = logoOf(slide);
			linked.background(stageBackground, slide, context.appearance, stageLogo);
		}
		const restyle = stageTheme !== state.deck?.theme;
		const keep = new Set<string>();
		let previous: Element = stageBackground;
		for (const element of slide.elements) {
			keep.add(element.id);
			let entry = stageNodes.get(element.id);
			if (!entry) {
				entry = { node: stageNode(element.id) };
				stageNodes.set(element.id, entry);
			}
			const { node } = entry;
			// Never repaint the element someone is typing in.
			const typing = state.editingId === element.id;
			if ((entry.element !== element || restyle) && !typing) {
				cssBox(node, element);
				linked.element(node, element, context.appearance);
				node.setAttribute("aria-label", elementLabel(element));
				entry.element = element;
			}
			if (previous.nextSibling !== node) previous.after(node);
			previous = node;
			const chosen = state.selection.has(element.id),
				// Resize handles belong to a single selected element.
				resizable = chosen && state.selection.size === 1 && !typing;
			node.classList.toggle("selected", chosen);
			node.setAttribute("aria-pressed", String(chosen));
			const grips = node.querySelector(":scope > .slides-resize");
			if (resizable && !grips) addHandles(node, element);
			else if (!resizable && grips)
				node
					.querySelectorAll(":scope > .slides-resize")
					.forEach((grip) => grip.remove());
			if (fresh.delete(element.id)) node.classList.add("fresh");
		}
		for (const [id, entry] of stageNodes)
			if (!keep.has(id)) {
				entry.node.remove();
				stageNodes.delete(id);
			}
		stageSlide = slide;
		stageTheme = state.deck?.theme;
	}
	function renderPresentation() {
		const slide = active();
		if (slide?.id !== presentedId) {
			if (presentedId && !stillMotion()) restart(presentStage, "switching");
			presentedId = slide?.id;
			pill.classList.add("show");
			clearTimeout(pillTimer);
			pillTimer = setTimeout(() => pill.classList.remove("show"), 1400);
		}
		paintCanvas(presentStage, slide);
		const index = slide ? state.deck!.slides.indexOf(slide) : -1;
		pill.textContent = `${index + 1} / ${state.deck?.slides.length ?? 0}`;
		button("previous").disabled = index <= 0;
		button("next").disabled = index >= (state.deck?.slides.length ?? 0) - 1;
	}
	function controls() {
		const write = canWrite(),
			slide = active();
		markSave();
		const count = state.deck?.slides.length ?? 0,
			at = slide ? state.deck!.slides.indexOf(slide) : -1;
		const position = count ? `${at + 1} / ${count}` : "0 / 0";
		if (button("slide-count").textContent !== position)
			button("slide-count").textContent = position;
		button("slide-previous").disabled = at <= 0;
		button("slide-next").disabled = at < 0 || at >= count - 1;
		button("undo").disabled = !write || !state.history.length;
		button("redo").disabled = !write || !state.future.length;
		button("add-slide").disabled = button("layouts").disabled =
			!write || (state.deck?.slides.length ?? 0) >= OS_DECK_MAX_SLIDES;
		button("insert").disabled =
			!write || !slide || slide.elements.length >= OS_SLIDE_MAX_ELEMENTS;
		button("upload").disabled = button("insert").disabled;
		for (const id of ["duplicate-element", "delete-element"])
			button(id).disabled = !write || !selectedElements().length;
		// Lining up needs two elements; spacing them evenly needs three.
		const many = selectedElements().length;
		button("align").disabled = !write || many < 2;
		const spacing = find("#align-menu").querySelectorAll<HTMLButtonElement>(
			'[data-align^="distribute"]',
		);
		spacing.forEach((item) => (item.disabled = !write || many < 3));
		const spacingRule = spacing[0]?.previousElementSibling;
		if (spacingRule instanceof HTMLElement) spacingRule.hidden = many < 3;
		spacing.forEach((item) => (item.hidden = many < 3));
		// Layer order changes one element at a time.
		for (const id of ["backward", "forward"])
			button(id).disabled = !write || !selected();
		button("format").disabled = !state.available;
		button("present").disabled = !state.available || !slide;
		button("more").disabled = !state.available || state.exporting;
		notes.disabled = !write || !slide;
		nav
			.querySelectorAll<HTMLButtonElement>("[data-act]")
			.forEach((action) => (action.disabled = !write));
		stage
			.querySelectorAll<HTMLButtonElement>(".slides-resize")
			.forEach((grip) => (grip.disabled = !write));
		// A disabled button swallows the keyboard; keep shortcuts working.
		const focused = document.activeElement;
		if (
			focused instanceof HTMLButtonElement &&
			focused.disabled &&
			main.contains(focused)
		)
			stage.focus({ preventScroll: true });
		if (state.inspectorOpen)
			properties
				.querySelectorAll<
					| HTMLInputElement
					| HTMLSelectElement
					| HTMLTextAreaElement
					| HTMLButtonElement
				>("input,select,textarea,button")
				.forEach((input) => (input.disabled = !write));
	}
	function render() {
		if (state.destroyed) return;
		renderStage();
		renderRail();
		const here = state.lit.get(stageSlideId ?? "");
		let turn = 0;
		for (const [id, { node }] of stageNodes) {
			const on = !!here?.has(id);
			node.classList.toggle("landed", on);
			node.style.animationDelay = on
				? `${landedDelay(turn++, here!.size)}ms`
				: "";
		}
		markLandedSlides();
		if (state.measureAuto) {
			state.measureAuto = false;
			recordAutoHeights();
		}
		if (state.words.size) markWords();
		renderInspector();
		renderSelbar();
		if (document.activeElement !== notes) notes.value = active()?.notes ?? "";
		if (!presenter.hidden) renderPresentation();
		controls();
	}

	// ---- Stage size ----

	/** Scale the slide to the largest size that fits the space around it. */
	/** The scale that shows the whole slide, or undefined before layout. */
	function fitScale() {
		const padding = parseFloat(getComputedStyle(canvasArea).paddingLeft) || 0;
		const width = canvasArea.clientWidth - padding * 2,
			height = canvasArea.clientHeight - padding * 2;
		if (width <= 0 || height <= 0) return undefined;
		return Math.max(120, Math.floor(Math.min(width, (height * 16) / 9))) / 1200;
	}
	/** Size the stage: fitted, or at the chosen zoom (never smaller than fit). */
	function fit() {
		const fitted = fitScale();
		if (fitted === undefined) return;
		if (zoom !== undefined && zoom <= fitted * 1.002) zoom = undefined;
		const scale = zoom ?? fitted;
		stage.style.width = `${Math.floor(1200 * scale)}px`;
		main.toggleAttribute("data-zoomed", zoom !== undefined);
		const label = zoom === undefined ? "Fit" : bridge.format.percent(zoom);
		button("zoom-fit").textContent = label;
		button("zoom-out").disabled = zoom === undefined;
		button("zoom-in").disabled = scale >= MAX_ZOOM;
	}
	/**
	 * Zoom to `scale` (undefined fits the slide), keeping the slide point under
	 * `anchor` (client coordinates; the middle of the view by default) in place.
	 */
	function setZoom(
		scale: number | undefined,
		anchor?: { x: number; y: number },
	) {
		const fitted = fitScale();
		if (fitted === undefined) return;
		const area = canvasArea.getBoundingClientRect();
		const at = anchor ?? {
			x: area.left + area.width / 2,
			y: area.top + area.height / 2,
		};
		const before = stage.getBoundingClientRect();
		const point =
			before.width > 0
				? {
						x: (at.x - before.left) / before.width,
						y: (at.y - before.top) / before.height,
					}
				: { x: 0.5, y: 0.5 };
		zoom =
			scale === undefined
				? undefined
				: Math.min(Math.max(MAX_ZOOM, fitted), Math.max(fitted, scale));
		fit();
		const after = stage.getBoundingClientRect();
		canvasArea.scrollLeft += after.left + point.x * after.width - at.x;
		canvasArea.scrollTop += after.top + point.y * after.height - at.y;
	}
	function stepZoom(by: 1 | -1) {
		const current = zoom ?? fitScale() ?? 1;
		setZoom(
			by > 0
				? (ZOOM_STEPS.find((step) => step > current * 1.002) ?? MAX_ZOOM)
				: [...ZOOM_STEPS].reverse().find((step) => step < current / 1.002),
		);
	}
	button("zoom-in").onclick = () => stepZoom(1);
	button("zoom-out").onclick = () => stepZoom(-1);
	button("zoom-fit").onclick = () => setZoom(undefined);
	// A trackpad pinch arrives as a wheel event with Ctrl held.
	canvasArea.addEventListener(
		"wheel",
		(event) => {
			if (!(event.ctrlKey || event.metaKey)) return;
			event.preventDefault();
			const factor = Math.exp(
				-Math.max(-50, Math.min(50, event.deltaY)) * 0.01,
			);
			setZoom((zoom ?? fitScale() ?? 1) * factor, {
				x: event.clientX,
				y: event.clientY,
			});
		},
		{ passive: false },
	);
	const fitObserver =
		typeof ResizeObserver === "function" ? new ResizeObserver(fit) : undefined;
	fitObserver?.observe(canvasArea);

	// ---- Writing on the slide ----

	/** The card or box part (eyebrow, title, body) under a pointer event. */
	function partAt(event: Event): CardPart | undefined {
		const part = (event.target as HTMLElement | null)?.closest?.<HTMLElement>(
			"[data-slide-part]",
		)?.dataset.slidePart;
		return part === "eyebrow" || part === "title" || part === "body"
			? part
			: undefined;
	}
	function beginText(elementId: string, part?: CardPart) {
		const element = active()?.elements.find((row) => row.id === elementId);
		if (!element || !canWrite() || NO_TEXT.includes(element.type)) return;
		if (state.editingId === elementId) return;
		commitText();
		selectOnly(elementId);
		state.editingId = elementId;
		render();
		const entry = stageNodes.get(elementId)!;
		const input = document.createElement("textarea");
		input.className = "slides-inline-editor";
		input.setAttribute("aria-label", "Edit canvas text");
		input.placeholder = "Type here";
		// A card or box is written part by part: the one clicked, else its
		// title, which shows the element's text when it has no title of its own.
		const container = element.type === "card" || element.type === "box";
		const key: CardPart | "text" = !container
			? "text"
			: part && part !== "title"
				? part
				: element.props?.title !== undefined
					? "title"
					: "text";
		input.value = (key === "text" ? element.text : element.props?.[key]) ?? "";
		// The editor takes the look of the part it replaces.
		const shown = entry.node.querySelector<HTMLElement>(
			`[data-slide-part="${part ?? "title"}"]`,
		);
		if (container && shown) {
			const look = getComputedStyle(shown);
			for (const name of [
				"font-size",
				"font-weight",
				"line-height",
				"color",
				"text-transform",
			])
				input.style.setProperty(name, look.getPropertyValue(name), "important");
		}
		entry.node.replaceChildren(input);
		entry.element = undefined;
		state.editing = input;
		input.focus();
		input.select();
		let remembered = false;
		input.onpointerdown = (event) => event.stopPropagation();
		input.ondblclick = (event) => event.stopPropagation();
		// Auto-height text grows with what is typed.
		const grow = () => {
			if (!element.props?.autoHeight) return;
			input.style.height = "auto";
			input.style.height = `${input.scrollHeight}px`;
		};
		input.addEventListener("input", grow);
		grow();
		input.oninput = () => {
			const current = active()?.elements.find((row) => row.id === elementId);
			if (!current) return;
			if (!remembered) {
				remember();
				state.group = "";
				remembered = true;
			}
			updateElement(
				key === "text"
					? { ...current, text: input.value }
					: { ...current, props: { ...current.props, [key]: input.value } },
			);
			changed(true);
			controls();
		};
		input.onblur = () => {
			if (state.editing !== input) return;
			state.editing = undefined;
			state.editingId = undefined;
			render();
			refreshExternal();
		};
		input.onkeydown = (event) => {
			event.stopPropagation();
			const command = event.metaKey || event.ctrlKey;
			if (command && event.key.toLowerCase() === "s") {
				event.preventDefault();
				void flush(true);
			} else if (
				element.type === "bullet" &&
				event.key === "Enter" &&
				!command &&
				!event.shiftKey &&
				!event.isComposing &&
				input.value.split("\n").filter((line) => line.trim()).length >=
					MAX_BULLETS
			) {
				// A list stays short enough to read from across the room.
				event.preventDefault();
				message(`A list holds up to ${MAX_BULLETS} points.`, false, 3000);
			} else if (
				event.key === "Escape" ||
				(event.key === "Enter" &&
					!event.isComposing &&
					// Enter finishes a line of text; in a bullet list it starts the
					// next point, and Shift+Enter always adds a line.
					(command || (!event.shiftKey && element.type !== "bullet")))
			) {
				event.preventDefault();
				input.blur();
				stage.focus({ preventScroll: true });
			}
		};
	}
	function commitText() {
		const input = state.editing;
		if (!input) return;
		input.blur();
		// A detached editor never reports its blur.
		if (state.editing === input) input.onblur?.(new FocusEvent("blur"));
	}

	const shared: SlidesContext = {
		state,
		root,
		bridge,
		context,
		slot,
		main,
		stage,
		nav,
		inspector,
		properties,
		layers,
		presenter,
		presentStage,
		notes,
		status,
		saveStatus,
		updates,
		guides,
		selbar,
		editable,
		linked,
		stageNodes,
		find,
		button,
		canWrite,
		active,
		selected,
		selectedElements,
		selectOnly,
		toggleSelected,
		keepSelection,
		adding,
		stillMotion,
		selectSlide,
		duplicateSlide,
		deleteSlide,
		moveSlide,
		logoOf,
		paintCanvas,
		stored,
		updateSlide,
		updateElement,
		mutate,
		controls,
		render,
		commitText,
		chooseImage,
		partAt,
		beginText,
		cssBox,
		addHandles,
		remember,
		updateElements,
		commitNotes,
		setMode,
		// Calls between modules are resolved when the editor handles an event.
		message: (text, error, flash) => message(text, error, flash),
		changed: () => changed(),
		scheduleSave: () => scheduleSave(),
		refreshExternal: () => refreshExternal(),
		resetRail: () => resetRail(),
		resetInspector: () => resetInspector(),
	};
	const {
		renderRail,
		resetRail,
		focusThumb,
		thumbCaption,
		markLandedSlides,
		disconnectRail,
	} = createSlidesRail(shared);
	const { paletteColors, renderInspector, setInspector, resetInspector } =
		createSlidesInspector(shared);
	const { beginPointer, disconnectPointer } = createSlidesPointer(shared);
	const {
		message,
		markSave,
		changed,
		flush,
		load,
		scheduleSave,
		refreshExternal,
		undoLanded,
		canUndoLanded,
		disconnectSync,
	} = createSlidesSync(shared);

	// ---- Bar, menus and panels ----

	const menus: Array<(focus?: boolean) => void> = [];
	function menu(trigger: HTMLButtonElement, list: HTMLElement) {
		const close = (focus = false) => {
			if (list.hidden) return;
			// Hand focus back only if it would otherwise be lost with the list.
			const inside = list.contains(document.activeElement);
			list.hidden = true;
			trigger.setAttribute("aria-expanded", "false");
			if (focus && inside) trigger.focus();
		};
		const items = () =>
			Array.from(
				list.querySelectorAll<HTMLButtonElement>("[role=menuitem]"),
			).filter((item) => !item.disabled && !item.hidden);
		const search = list.querySelector<HTMLInputElement>(".slides-menu-search");
		const filter = () => {
			if (!search) return;
			const query = search.value.trim().toLowerCase();
			for (const item of list.querySelectorAll<HTMLButtonElement>(
				"[role=menuitem]",
			))
				item.hidden =
					!!query && !item.textContent!.toLowerCase().includes(query);
			for (const rule of list.querySelectorAll("hr")) rule.hidden = !!query;
		};
		if (search) search.oninput = filter;
		const open = () => {
			for (const other of menus) other();
			if (search) {
				search.value = "";
				filter();
			}
			list.hidden = false;
			trigger.setAttribute("aria-expanded", "true");
			(search ?? items()[0])?.focus();
		};
		trigger.onclick = () => {
			if (!list.hidden) return close();
			open();
		};
		list.onkeydown = (event) => {
			const all = items(),
				at = all.indexOf(document.activeElement as HTMLButtonElement);
			const typing = event.target === search;
			if (typing && event.key === "Enter") all[0]?.click();
			else if (typing && (event.key === "Home" || event.key === "End")) return;
			else if (event.key === "Escape") close(true);
			else if (event.key === "ArrowDown") all[(at + 1) % all.length]?.focus();
			else if (event.key === "ArrowUp")
				all[(at - 1 + all.length) % all.length]?.focus();
			else if (event.key === "Home") all[0]?.focus();
			else if (event.key === "End") all.at(-1)?.focus();
			else if (event.key === "Tab") return close();
			else return;
			event.preventDefault();
			event.stopPropagation();
		};
		list.addEventListener("click", (event) => {
			if ((event.target as HTMLElement).closest("[role=menuitem]")) close(true);
		});
		menus.push(close);
		return open;
	}
	const openInsert = menu(button("insert"), find("#insert-menu"));
	menu(button("more"), find("#more-menu"));
	menu(button("align"), find("#align-menu"));
	menu(button("layouts"), find("#layout-menu"));
	// Go to slide: the counter opens a list of every slide by number and title.
	menu(button("slide-count"), gotoMenu);
	const openGoto = button("slide-count").onclick!;
	button("slide-count").onclick = (event) => {
		if (gotoMenu.hidden)
			gotoMenu.replaceChildren(
				...(state.deck?.slides ?? []).map((slide, index) => {
					const item = document.createElement("button");
					item.setAttribute("role", "menuitem");
					item.textContent = `${index + 1}. ${thumbCaption(slide.id) || slide.name}`;
					if (slide === active()) item.setAttribute("aria-current", "true");
					item.onclick = () => selectSlide(index);
					return item;
				}),
			);
		openGoto.call(button("slide-count"), event);
	};
	button("slide-previous").onclick = () => step(-1);
	button("slide-next").onclick = () => step(1);
	function toggleRail() {
		const hide = main.dataset.rail !== "hidden";
		if (hide) main.dataset.rail = "hidden";
		else delete main.dataset.rail;
		button("toggle-rail").textContent = hide
			? "Show slide list"
			: "Hide slide list";
		fit();
	}
	button("toggle-rail").onclick = toggleRail;
	const shortcuts = find("#shortcuts");
	let shortcutsFrom: HTMLElement | null = null;
	function showShortcuts(show: boolean) {
		if (show === !shortcuts.hidden) return;
		shortcuts.hidden = !show;
		if (show) {
			shortcutsFrom = document.activeElement as HTMLElement | null;
			shortcuts.focus();
		} else shortcutsFrom?.focus?.();
	}
	button("show-shortcuts").onclick = () => showShortcuts(true);
	button("close-shortcuts").onclick = () => showShortcuts(false);
	shortcuts.onclick = (event) => {
		if (event.target === shortcuts) showShortcuts(false);
	};
	/**
	 * Store the drawn height of auto-height text on this slide, so snapping,
	 * the selection box and exports know how tall it is. Runs only after the
	 * person's own edit, so opening a deck never changes it.
	 */
	function recordAutoHeights() {
		const slide = active();
		const scale = stage.getBoundingClientRect().height / 675;
		if (!slide || !canWrite() || !(scale > 0)) return;
		const next = slide.elements.flatMap((element) => {
			if (!element.props?.autoHeight) return [];
			const node = stageNodes.get(element.id)?.node;
			const drawn = node ? Math.round(node.offsetHeight / scale) : 0;
			return drawn > 0 && drawn !== element.height
				? [{ ...element, height: Math.min(900, drawn) }]
				: [];
		});
		if (next.length) updateElements(next);
	}
	/**
	 * Light up the words someone else just added, without touching the slide's
	 * markup: a CSS highlight over ranges of the drawn text. Browsers without
	 * highlights still show the element's own glow.
	 */
	function markWords() {
		const pending = state.words;
		state.words = new Map();
		const registry = globalThis as {
			CSS?: { highlights?: Map<string, unknown> };
			Highlight?: new (...ranges: Range[]) => unknown;
		};
		const highlights = registry.CSS?.highlights,
			Highlight = registry.Highlight;
		if (!highlights || !Highlight) return;
		const ranges: Range[] = [];
		for (const [id, before] of pending) {
			const node = stageNodes.get(id)?.node;
			if (!node) continue;
			const probe = document.createElement("div");
			probe.innerHTML = slideElementMarkup(
				before,
				"canvas",
				context.appearance,
			);
			const text = node.textContent ?? "";
			const added = addedWordRanges(probe.textContent ?? "", text);
			if (!added.length) continue;
			// Walk the drawn text once, cutting a range for each added stretch.
			const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
			let offset = 0,
				current: Node | null;
			const spots: Array<[Node, number]> = [];
			while ((current = walker.nextNode())) {
				spots.push([current, offset]);
				offset += current.textContent?.length ?? 0;
			}
			const at = (position: number): [Node, number] | undefined => {
				for (let index = spots.length - 1; index >= 0; index--) {
					const [textNode, start] = spots[index]!;
					if (position >= start) return [textNode, position - start];
				}
			};
			for (const [start, end] of added) {
				const from = at(start),
					to = at(end);
				if (!from || !to) continue;
				const range = document.createRange();
				range.setStart(...from);
				range.setEnd(...to);
				ranges.push(range);
			}
		}
		if (!ranges.length) return;
		highlights.set("slides-added", new Highlight(...ranges));
		clearTimeout(wordsTimer);
		wordsTimer = setTimeout(
			() => highlights.delete("slides-added"),
			LANDED_SHOWN_MS + 1_600,
		);
	}
	/** Switch between viewing and editing. Leaving edit mode keeps every change. */
	function setMode(edit: boolean, draw = true) {
		if (!editable || edit === state.editMode) return;
		if (!edit) {
			commitText();
			selectOnly();
			setInspector(false);
		}
		state.editMode = edit;
		main.dataset.mode = edit ? "edit" : "view";
		const mode = button("mode");
		mode.textContent = edit ? "Done" : "Edit";
		mode.title = edit ? "Done editing (E)" : "Edit (E)";
		mode.setAttribute("aria-pressed", String(edit));
		for (const item of nav.querySelectorAll<HTMLElement>(".slides-thumb"))
			item.draggable = edit;
		if (draw) render();
	}
	button("mode").onclick = () => setMode(!state.editMode);
	main.dataset.mode = "view";
	/** Rebuild the floating bar for the current selection, above it on the slide. */
	function renderSelbar() {
		const chosen = selectedElements();
		if (!chosen.length || !canWrite() || state.editing || state.pointer) {
			selbar.hidden = true;
			return;
		}
		const one = chosen.length === 1 ? chosen[0] : undefined;
		const texts = chosen.filter((element) => !NO_TEXT.includes(element.type));
		const tool = (
			label: string,
			content: string,
			run: () => void,
			pressed?: boolean,
		) => {
			const control = document.createElement("button");
			control.type = "button";
			control.title = label;
			control.setAttribute("aria-label", label);
			if (pressed !== undefined)
				control.setAttribute("aria-pressed", String(pressed));
			control.innerHTML = content;
			control.onclick = run;
			return control;
		};
		const gap = () => {
			const line = document.createElement("span");
			line.className = "slides-selbar-gap";
			return line;
		};
		const restyle = (
			make: (element: OsPresentationElement) => OsPresentationElement,
			targets: OsPresentationElement[],
			together: string,
		) => mutate(() => updateElements(targets.map(make)), together);
		const chips = (
			targets: OsPresentationElement[],
			key: "color" | "background",
		) =>
			paletteColors()
				.slice(0, 4)
				.map(([name, color]) => {
					const chip = tool(
						`${key === "color" ? "Text" : "Fill"} ${name}`,
						"",
						() =>
							restyle(
								(element) => ({
									...element,
									style: { ...element.style, [key]: color },
								}),
								targets,
								`color:${key}`,
							),
						targets.every(
							(element) =>
								hexColor(element.style[key], "") === hexColor(color, color),
						),
					);
					chip.className = "slides-selbar-chip";
					chip.style.background = color;
					return chip;
				});
		const parts: HTMLElement[] = [
			tool("Format", "Format", () => setInspector(true, true)),
		];
		if (texts.length) {
			const sizes = new Set(
				texts.map((element) => element.style.fontSize ?? 24),
			);
			const size = document.createElement("span");
			size.className = "slides-selbar-size";
			size.textContent = sizes.size === 1 ? String([...sizes][0]) : "–";
			parts.push(
				gap(),
				tool("Smaller text", "−", () => stepFontSize(-1)),
				size,
				tool("Larger text", "+", () => stepFontSize(1)),
				...chips(texts, "color"),
			);
			if (one && texts.length === 1) {
				const align = one.style.textAlign ?? "left";
				const next =
					align === "left" ? "center" : align === "center" ? "right" : "left";
				parts.push(
					tool(
						`Align ${next}`,
						editorIcon(
							align === "left"
								? "alignLeft"
								: align === "center"
									? "alignCenter"
									: "alignRight",
						),
						() =>
							restyle(
								(element) => ({
									...element,
									style: { ...element.style, textAlign: next },
								}),
								[one],
								"",
							),
					),
				);
			}
		}
		const shapes = chosen.filter((element) => element.type === "shape");
		if (shapes.length) parts.push(gap(), ...chips(shapes, "background"));
		if (one?.type === "arrow")
			parts.push(
				gap(),
				tool(
					"Dashed line",
					"Dashed",
					() =>
						restyle(
							(element) => ({
								...element,
								props: {
									...element.props,
									dashed: !element.props?.dashed || undefined,
								},
							}),
							[one],
							"",
						),
					!!one.props?.dashed,
				),
			);
		if (
			one &&
			(one.type === "image" || one.type === "svg" || one.type === "logo")
		)
			parts.push(
				gap(),
				tool(one.src ? "Replace image" : "Add image", editorIcon("image"), () =>
					chooseImage(one.id),
				),
			);
		parts.push(
			gap(),
			tool("Duplicate", editorIcon("copy"), () => elementAction("duplicate")),
		);
		if (one)
			parts.push(
				tool("Bring forward", editorIcon("front"), () =>
					elementAction("forward"),
				),
				tool("Send backward", editorIcon("back"), () =>
					elementAction("backward"),
				),
			);
		parts.push(
			tool("Delete", editorIcon("trash"), () => elementAction("delete")),
		);
		selbar.replaceChildren(...parts);
		// Above the selection, or below it when it touches the top of the slide.
		const box = groupBox(chosen);
		const below = box.y < 70;
		selbar.dataset.side = below ? "below" : "above";
		selbar.style.left = `${((box.x + box.width / 2) / 1200) * 100}%`;
		selbar.style.top = `${((below ? box.y + box.height : box.y) / 675) * 100}%`;
		selbar.hidden = false;
	}
	/** Step the selected text's font size along the type scale, as one undo step. */
	function stepFontSize(by: 1 | -1) {
		const along = (current: number) =>
			by > 0
				? (TYPE_SCALE.find((size) => size > current) ?? TYPE_SCALE.at(-1)!)
				: ([...TYPE_SCALE].reverse().find((size) => size < current) ??
					TYPE_SCALE[0]!);
		const texts = selectedElements().filter(
			(element) => !NO_TEXT.includes(element.type),
		);
		if (!texts.length || !canWrite()) return;
		const next = texts.map((element) => ({
			...element,
			style: {
				...element.style,
				fontSize: along(element.style.fontSize ?? 24),
			},
		}));
		if (
			next.every(
				(element, index) =>
					element.style.fontSize === texts[index]!.style.fontSize,
			)
		)
			return;
		mutate(
			() => updateElements(next),
			`font-size:${[...state.selection].join()}`,
		);
	}
	const onOutside = (event: Event) => {
		if (!(event.target as HTMLElement).closest?.(".slides-menu-anchor"))
			for (const close of menus) close();
	};
	document.addEventListener("pointerdown", onOutside);
	button("undo").onclick = () => travel(state.history, state.future);
	button("redo").onclick = () => travel(state.future, state.history);
	for (const item of root.querySelectorAll<HTMLButtonElement>("[data-insert]"))
		item.onclick = () =>
			insertElement(item.dataset.insert as OsPresentationElementType);
	for (const [id, action] of [
		["duplicate-element", "duplicate"],
		["delete-element", "delete"],
		["backward", "backward"],
		["forward", "forward"],
	] as const)
		button(id).onclick = () => elementAction(action);
	for (const item of root.querySelectorAll<HTMLButtonElement>("[data-align]"))
		item.onclick = () => alignSelection(item.dataset.align as SlideAlignMode);
	/** Line up or evenly space the selection, as one change. */
	function alignSelection(mode: SlideAlignMode) {
		const chosen = selectedElements();
		const moves = alignSlideElements(chosen, mode);
		if (!moves.length) return;
		const byId = new Map(chosen.map((element) => [element.id, element]));
		mutate(() =>
			updateElements(
				moves.map(({ id, x, y }) =>
					updateElementGeometry(byId.get(id)!, { x, y }),
				),
			),
		);
	}
	button("add-slide").onclick = () => addSlide();
	for (const item of root.querySelectorAll<HTMLButtonElement>("[data-layout]"))
		item.onclick = () => addSlide(item.dataset.layout as NewSlideLayout);
	button("format").onclick = () => setInspector(!state.inspectorOpen);
	notes.onchange = commitNotes;
	async function insertImage(file: File) {
		if (!canWrite() || !active()) return;
		try {
			const src = await storeImage(await fileToSlideImageSource(file));
			const slide = active();
			if (!slide || !canWrite()) return;
			const type = file.type === "image/svg+xml" ? "svg" : "image";
			const element = newSlideElement(type, sameType(slide, type));
			element.src = src;
			element.text = file.name;
			addElement(element);
		} catch (error) {
			message(reason(error), true, 6000);
		}
	}
	/** Put a chosen image into an existing image, SVG or logo element, or the deck logo. */
	async function replaceImage(file: File, id: string) {
		if (!canWrite()) return;
		try {
			const src = await storeImage(await fileToSlideImageSource(file));
			if (id === DECK_LOGO) {
				if (!state.deck || !canWrite()) return;
				mutate(() => {
					state.deck = {
						...state.deck!,
						logo: {
							position: "top-right",
							showOnCover: false,
							...state.deck!.logo,
							src,
						},
					};
				});
				return;
			}
			const current = active()?.elements.find((element) => element.id === id);
			if (!current || !canWrite()) return;
			mutate(() =>
				updateElement({
					...current,
					src,
					text: current.type === "logo" ? current.text : file.name,
				}),
			);
		} catch (error) {
			message(reason(error), true, 6000);
		}
	}
	const imageInput = find<HTMLInputElement>("#image-file");
	let replacing: string | undefined;
	function chooseImage(id?: string) {
		replacing = id;
		imageInput.click();
	}
	button("upload").onclick = () => chooseImage();
	imageInput.onchange = () => {
		const file = imageInput.files?.[0];
		if (file && replacing) void replaceImage(file, replacing);
		else if (file) void insertImage(file);
		replacing = undefined;
		imageInput.value = "";
	};
	stage.ondragover = (event) => {
		event.preventDefault();
	};
	stage.ondrop = (event) => {
		const file = slideImageFile(event.dataTransfer);
		if (file) {
			event.preventDefault();
			void insertImage(file);
		}
	};
	const onPaste = (event: ClipboardEvent) => {
		const target = event.target as HTMLElement;
		if (target.closest("input,textarea,[contenteditable=true]")) return;
		const file = slideImageFile(event.clipboardData);
		if (file) {
			event.preventDefault();
			void insertImage(file);
		}
	};
	root.addEventListener("paste", onPaste);

	// ---- Presenting ----

	/** Controls and the cursor fade away while the pointer rests. */
	function wake() {
		presenter.classList.remove("idle");
		clearTimeout(idleTimer);
		if (!presenter.hidden)
			idleTimer = setTimeout(() => presenter.classList.add("idle"), 2200);
	}
	const step = (by: number) =>
		selectSlide((state.deck?.slides.indexOf(active()!) ?? 0) + by);
	button("present").onclick = () => {
		commitText();
		presentedId = undefined;
		presenter.hidden = false;
		bridge.present?.(true);
		renderPresentation();
		presenter.focus({ preventScroll: true });
		wake();
	};
	button("exit").onclick = () => {
		if (!presenter.hidden) bridge.present?.(false);
		presenter.hidden = true;
		clearTimeout(idleTimer);
		render();
		button("present").focus();
	};
	button("previous").onclick = () => step(-1);
	button("next").onclick = () => step(1);
	presentStage.onclick = () => step(1);
	presenter.onpointermove = wake;
	presenter.onpointerdown = wake;

	// ---- Export ----

	// ---- Keyboard ----

	const onKeyDown = (event: KeyboardEvent) => {
		const command = event.metaKey || event.ctrlKey;
		if (command && event.key.toLowerCase() === "s") {
			event.preventDefault();
			void flush(true);
			return;
		}
		if (!shortcuts.hidden) {
			if (event.key === "Escape" || (command && event.key === "/")) {
				event.preventDefault();
				showShortcuts(false);
			}
			return;
		}
		const target = event.target as HTMLElement;
		if (
			target.closest(
				"input,textarea,select,summary,[contenteditable=true],[role=menu]",
			)
		)
			return;
		if (!presenter.hidden) {
			const last = (state.deck?.slides.length ?? 1) - 1;
			if (event.key === "Escape") button("exit").click();
			else if (
				["ArrowRight", "ArrowDown", "PageDown"].includes(event.key) ||
				(event.key === " " && !target.closest("button"))
			)
				step(1);
			else if (["ArrowLeft", "ArrowUp", "PageUp"].includes(event.key)) step(-1);
			else if (event.key === "Home") selectSlide(0);
			else if (event.key === "End") selectSlide(last);
			else return;
			event.preventDefault();
			wake();
			return;
		}
		if (command && event.key.toLowerCase() === "z") {
			event.preventDefault();
			// The agent's change is the newest one: undo takes that back first.
			if (!event.shiftKey && canUndoLanded()) undoLanded();
			else button(event.shiftKey ? "redo" : "undo").click();
			return;
		}
		if (command && event.key.toLowerCase() === "y") {
			event.preventDefault();
			button("redo").click();
			return;
		}
		if (
			command &&
			!event.altKey &&
			["=", "+", "-", "_", "0"].includes(event.key)
		) {
			event.preventDefault();
			if (event.key === "0") setZoom(undefined);
			else stepZoom(event.key === "=" || event.key === "+" ? 1 : -1);
			return;
		}
		if (command && !event.altKey && event.key === "/") {
			event.preventDefault();
			showShortcuts(true);
			return;
		}
		if (command && !event.altKey && event.key === "\\") {
			event.preventDefault();
			toggleRail();
			return;
		}
		if (command && event.shiftKey && [".", ">", ",", "<"].includes(event.key)) {
			event.preventDefault();
			stepFontSize(event.key === "." || event.key === ">" ? 1 : -1);
			return;
		}
		if (!command && !event.altKey && event.key === "/" && canWrite()) {
			event.preventDefault();
			openInsert();
			return;
		}
		if (
			!command &&
			!event.altKey &&
			!event.shiftKey &&
			event.key.toLowerCase() === "e" &&
			editable
		) {
			event.preventDefault();
			setMode(!state.editMode);
			return;
		}
		if (
			!command &&
			!event.altKey &&
			!event.shiftKey &&
			event.key.toLowerCase() === "f" &&
			!target.closest("button")
		) {
			event.preventDefault();
			button("present").click();
			return;
		}
		const action = slideElementShortcut(event);
		if (action) {
			event.preventDefault();
			elementAction(action);
			return;
		}
		if (event.key === "Escape") {
			if (state.selection.size) {
				selectOnly();
				render();
			} else if (state.inspectorOpen) setInspector(false);
			return;
		}
		const chosen = selectedElements();
		if (!chosen.length) {
			// The slide list handles its own arrow keys.
			if (target.closest(".slides-rail") || command || event.altKey) return;
			const last = (state.deck?.slides.length ?? 1) - 1;
			if (["ArrowRight", "PageDown"].includes(event.key)) step(1);
			else if (event.key === " " && !target.closest("button")) step(1);
			else if (["ArrowLeft", "PageUp"].includes(event.key)) step(-1);
			else if (event.key === "Home") selectSlide(0);
			else if (event.key === "End") selectSlide(last);
			else return;
			event.preventDefault();
			return;
		}
		if (event.key === "Enter") {
			// Enter on a button presses that button.
			if (target.closest("button")) return;
			event.preventDefault();
			setInspector(true, true);
			return;
		}
		if (event.key === "Delete" || event.key === "Backspace") {
			event.preventDefault();
			elementAction("delete");
			return;
		}
		const delta = event.shiftKey ? 10 : 1;
		const [dx, dy] =
			{
				ArrowLeft: [-delta, 0],
				ArrowRight: [delta, 0],
				ArrowUp: [0, -delta],
				ArrowDown: [0, delta],
			}[event.key] ?? [];
		if (dx === undefined || dy === undefined) return;
		event.preventDefault();
		// The selection moves together; a run of nudges is one undo step and one save.
		const [shiftX, shiftY] = groupShift(chosen, dx, dy);
		mutate(
			() =>
				updateElements(
					chosen.map((element) =>
						updateElementGeometry(element, {
							x: element.x + shiftX,
							y: element.y + shiftY,
						}),
					),
				),
			`nudge:${chosen.map((element) => element.id).join(",")}`,
		);
	};
	root.addEventListener("keydown", onKeyDown);
	await load();
	return {
		save: () => flush(true),
		destroy() {
			state.destroyed = true;
			for (const timer of [idleTimer, pillTimer, wordsTimer])
				clearTimeout(timer);
			fitObserver?.disconnect();
			disconnectRail();
			disconnectSync();
			document.removeEventListener("pointerdown", onOutside);
			root.removeEventListener("keydown", onKeyDown);
			root.removeEventListener("paste", onPaste);
			disconnectPointer();
			style.remove();
		},
	};
}
