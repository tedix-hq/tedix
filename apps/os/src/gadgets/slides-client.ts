import type { OsPresentationElement } from "@tedix/api-contract/schemas/os-output-presentation";
import {
	OS_DECK_MAX_SLIDES,
	OS_SLIDE_MAX_ELEMENTS,
} from "@tedix/api-contract/utils/os-output-limits";
import type { PresentationAppearance } from "@tedix/api-contract/utils/presentation-style";
import { createSlideLinkedImages } from "../lib/slide-linked-images";
import { landedDelay } from "../lib/landed-changes";
import {
	createSlidesState,
	type SlidesClientBridge,
	type SlidesContext,
} from "./slides-context";
import { germanCopy } from "@/shared/os-copy-de";
import { mountPeoplePlaces } from "./people-places";
import { createSlidesClipboard } from "./slides-clipboard";
import { createSlidesComments } from "./slides-comments";
import { createSlidesEdit } from "./slides-edit";
import { createSlidesFind } from "./slides-find";
import { createSlidesImages } from "./slides-images";
import { createSlidesInspector } from "./slides-inspector";
import { createSlidesKeyboard } from "./slides-keyboard";
import { createSlidesMeasure } from "./slides-measure";
import { createSlidesMenus } from "./slides-menus";
import { createSlidesPointer } from "./slides-pointer";
import { createSlidesPresent } from "./slides-present";
import { mountSlidesReportFigures } from "./slides-report-figures";
import { createSlidesRail } from "./slides-rail";
import { createSlidesSelbar } from "./slides-selbar";
import { createSlidesSheetCharts } from "./slides-sheet-charts";
import { createSlidesSheetLinks } from "./slides-sheet-links";
import { createSlidesStage } from "./slides-stage";
import { mountSlidesBrand } from "./slides-brand-panel";
import { createSlidesSync } from "./slides-sync";
import { createSlidesTables } from "./slides-tables";
import { createSlidesTextEdit } from "./slides-text-edit";
import { createSlidesZoom } from "./slides-zoom";
import { SLIDES_STYLE_TEXT, slidesShellHtml } from "./slides-markup";

type Context = {
	workspaceId: string;
	role: string;
	settings: { slot: string };
	grants: { slot: string; operations: string[] }[];
	capabilities?: string[];
	canCompareFigures?: boolean;
	appearance?: PresentationAppearance;
};

/**
 * Mount the slides editor in `root`. The behaviour lives in the focused
 * modules beside this file; this one builds the page and wires them together.
 */
export async function mountSlidesClient(
	root: HTMLElement,
	bridge: SlidesClientBridge,
) {
	const mac = /Mac|iPhone|iPad/.test(navigator.platform ?? "");
	const style = document.createElement("style");
	style.textContent = SLIDES_STYLE_TEXT;
	document.head.append(style);
	root.innerHTML = slidesShellHtml(mac);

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
		notes = find<HTMLTextAreaElement>("#notes"),
		status = find(".slides-status"),
		saveStatus = find(".editor-save-status"),
		updates = find(".slides-updates");
	const guides = document.createElement("div");
	guides.className = "slides-guides";
	const selbar = document.createElement("div");
	selbar.className = "slides-selbar";
	selbar.setAttribute("role", "toolbar");
	selbar.setAttribute("aria-label", "Selection actions");
	selbar.hidden = true;
	selbar.addEventListener("pointerdown", (event) => event.stopPropagation());
	selbar.addEventListener("dblclick", (event) => event.stopPropagation());
	let context: Context;
	try {
		context = await bridge.call<Context>("context");
		if (!context.settings?.slot || !context.workspaceId)
			throw new Error("Presentation slot is not configured");
	} catch (error) {
		style.remove();
		throw error;
	}
	const slot = context.settings.slot;
	// The frame has no network: linked images and images stored with the file
	// are drawn from copies the host embeds. They are for display only and
	// never enter the presentation.
	const linked = createSlideLinkedImages(
		root,
		async (url) =>
			(await bridge.call<{ dataUrl: string }>("outputs.image", { slot, url }))
				.dataUrl,
	);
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
	// What the stage currently shows, so a change repaints only
	// the nodes whose slide or element actually changed.
	const stageNodes = new Map<
		string,
		{ node: HTMLElement; element?: OsPresentationElement }
	>();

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
		if (state.croppingId !== id) state.croppingId = undefined;
		state.selection = new Set(id ? [id] : []);
	};
	const toggleSelected = (id: string) => {
		state.croppingId = undefined;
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

	/*
	 * The shared context. Each module reads the editor through it; calls that
	 * reach a module created below go through a wrapper, resolved when called.
	 */
	const shared: SlidesContext = {
		state,
		root,
		bridge,
		context,
		slot,
		main,
		stage,
		canvasArea,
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
		selectSlide: (index, focus) => selectSlide(index, focus),
		duplicateSlide: (id) => duplicateSlide(id),
		deleteSlide: (id) => deleteSlide(id),
		moveSlide: (id, to) => moveSlide(id, to),
		moveSlides: (ids, by) => moveSlides(ids, by),
		addSlide: (layout) => addSlide(layout),
		addElement: (element) => addElement(element),
		placeFreely: (element, size) => measure.placeFreely(element, size),
		sameType: (slide, type) => sameType(slide, type),
		logoOf: (slide) => logoOf(slide),
		paintCanvas: (container, slide) => paintCanvas(container, slide),
		stored: (source, apply) => stored(source, apply),
		updateSlide: (next, inheritLayout) => updateSlide(next, inheritLayout),
		updateElement: (next) => updateElement(next),
		mutate: (action, together) => mutate(action, together),
		chooseImage: (id) => chooseImage(id),
		partAt: (event) => partAt(event),
		beginText: (id, part) => beginText(id, part),
		editTable: (id, cell) => editTable(id, cell),
		commitText: () => commitText(),
		renderStage: (elements) => renderStage(elements),
		beginPointer: (event, id, handle) => beginPointer(event, id, handle),
		updateElements: (next) => updateElements(next),
		elementAction: (action) => elementAction(action),
		remember: () => remember(),
		commitNotes: () => commitNotes(),
		setMode: (edit, draw) => setMode(edit, draw),
		controls: () => controls(),
		render: () => render(),
		focusThumb: (id) => focusThumb(id),
		thumbCaption: (id) => thumbCaption(id),
		paletteColors: () => paletteColors(),
		setInspector: (open, focus) => setInspector(open, focus),
		markSave: () => markSave(),
		flush: (asked) => flush(asked),
		undoLanded: () => undoLanded(),
		canUndoLanded: () => canUndoLanded(),
		step: (by) => step(by),
		presentationKey: (key) => present.onKey(key),
		wake: () => wake(),
		showShortcuts: (show) => showShortcuts(show),
		toggleRail: () => toggleRail(),
		openInsert: () => openInsert(),
		fit: () => fit(),
		fitScale: () => fitScale(),
		setZoom: (scale, anchor) => setZoom(scale, anchor),
		stepZoom: (by) => stepZoom(by),
		stepFontSize: (by) => stepFontSize(by),
		canComment: () => comments.available,
		comment: () => comments.start(),
		// Calls between modules are resolved when the editor handles an event.
		message: (text, error, flash) => message(text, error, flash),
		changed: (typing) => changed(typing),
		scheduleSave: () => scheduleSave(),
		refreshExternal: () => refreshExternal(),
		resetRail: () => resetRail(),
		resetInspector: () => resetInspector(),
	};
	const {
		renderRail,
		selectedSlides,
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
		refreshAccessStatus,
		markSave,
		openSearchPassage,
		changed,
		flush,
		load,
		scheduleSave,
		refreshExternal,
		undoLanded,
		canUndoLanded,
		disconnectSync,
	} = createSlidesSync(shared);
	const zoom = createSlidesZoom(shared);
	const { fit, fitScale, setZoom, stepZoom } = zoom;
	const { logoOf, paintCanvas, renderStage } = createSlidesStage(shared);
	const { partAt, beginText, commitText } = createSlidesTextEdit(shared);
	const {
		remember,
		updateSlide,
		updateElements,
		updateElement,
		mutate,
		elementAction,
		addElement,
		addSlide,
		duplicateSlide,
		placeSlides,
		deleteSlide,
		moveSlide,
		moveSlides,
		selectSlide,
		commitNotes,
		sameType,
	} = createSlidesEdit(shared);
	const { editTable, dispose: disposeTables } = createSlidesTables(shared);
	const {
		stored,
		storeImage,
		chooseImage,
		dispose: disposeImages,
	} = createSlidesImages(shared);
	mountSlidesBrand(
		shared,
		!visitor &&
			context.capabilities?.includes("slides.workspaceBrand") === true,
	);
	const charts = createSlidesSheetCharts(shared, storeImage, !visitor);
	const sheetLinks = createSlidesSheetLinks(shared, !visitor);
	const figureReview = mountSlidesReportFigures(
		shared,
		!!context.canCompareFigures,
	);
	const { renderSelbar, stepFontSize } = createSlidesSelbar(
		shared,
		charts.refresh,
	);
	const comments = createSlidesComments(shared, refreshAccessStatus);
	const measure = createSlidesMeasure(shared);
	const present = createSlidesPresent(shared);
	const { step, wake, renderPresentation } = present;
	const {
		openInsert,
		showShortcuts,
		toggleRail,
		dispose: disposeMenus,
	} = createSlidesMenus(shared, selectedSlides);
	const slideFind = createSlidesFind(shared);
	const { dispose: disposeKeyboard } = createSlidesKeyboard(
		shared,
		slideFind.show,
	);
	const disposeClipboard = createSlidesClipboard(
		shared,
		selectedSlides,
		placeSlides,
		storeImage,
	);

	// ---- Controls and rendering ----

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
		mode.textContent = edit
			? germanCopy("Done", "Fertig")
			: germanCopy("Edit", "Bearbeiten");
		mode.title = edit
			? germanCopy("Done editing (E)", "Bearbeitung beenden (E)")
			: germanCopy("Edit (E)", "Bearbeiten (E)");
		mode.setAttribute("aria-pressed", String(edit));
		for (const item of nav.querySelectorAll<HTMLElement>(".slides-thumb"))
			item.draggable = edit;
		if (draw) render();
	}
	button("mode").onclick = () => setMode(!state.editMode);
	main.dataset.mode = "view";
	button("format").onclick = () => setInspector(!state.inspectorOpen);

	let printedDeck: typeof state.deck;
	let printFrame = 0;
	function controls() {
		// Browser print paginates the host document, not the sandboxed canvas.
		if (
			!printFrame &&
			(state.available ? state.deck : undefined) !== printedDeck
		) {
			printFrame = requestAnimationFrame(() => {
				printFrame = 0;
				printedDeck = state.available ? state.deck : undefined;
				void bridge
					.call(
						"slides.printContent",
						printedDeck
							? {
									...printedDeck,
									slides: printedDeck.slides.map(
										({ notes: _notes, ...slide }) => slide,
									),
								}
							: null,
					)
					.catch(() => undefined);
			});
		}
		const write = canWrite(),
			slide = active();
		const help = write
			? "Select an element to move or resize it. Double-click text to write. Arrow keys move the selected element; Shift moves by 10 pixels. Press Enter to format the selected element. Drop or paste a picture, Sheet chart or cells onto the canvas."
			: editable && state.available
				? "Choose Edit to make changes, or Present to show your slides."
				: "Use the slide list to move between slides, or choose Present.";
		const canvasHelp = find("#slides-help");
		if (canvasHelp.textContent !== help) canvasHelp.textContent = help;
		find("#slides-editing-shortcuts").hidden = !write;
		slideFind.refresh();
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
		button("slide-menu-toggle").disabled = !write || !slide;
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
		button("speaker").disabled = button("present").disabled =
			!state.available || !slide;
		button("more").disabled = !state.available || state.exporting;
		button("check-figures").disabled = !state.available || state.loading;
		button("copy-slides").disabled = !state.available || state.loading;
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
		const here = state.lit.get(active()?.id ?? "");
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
			measure.recordAutoHeights();
		}
		if (state.words.size) measure.markWords();
		renderInspector();
		renderSelbar();
		sheetLinks.render();
		comments.update();
		if (document.activeElement !== notes) notes.value = active()?.notes ?? "";
		// An empty box to write in means nothing to someone who can only look.
		find(".slides-notes").hidden = !editable && !notes.value;
		if (!presenter.hidden) renderPresentation();
		controls();
	}

	let places: ReturnType<typeof mountPeoplePlaces> | undefined;
	const destroy = () => {
		state.destroyed = true;
		places?.stop();
		cancelAnimationFrame(printFrame);
		comments.stop();
		zoom.dispose();
		disconnectRail();
		disconnectSync();
		disposeMenus();
		disposeKeyboard();
		disposeClipboard();
		disposeImages();
		disposeTables();
		charts.dispose();
		sheetLinks.dispose();
		figureReview?.stop();
		measure.dispose();
		present.dispose();
		disconnectPointer();
		style.remove();
	};
	try {
		await load();
		void sheetLinks.refresh();
		await bridge.onNavigate?.(openSearchPassage);
		places = mountPeoplePlaces({
			bridge,
			slot,
			root: main,
			place: () => {
				const slide = active();
				return slide
					? {
							target: `${slide.id}/${[...state.selection].at(-1) ?? ""}`,
							anchor: 0,
							head: 0,
						}
					: null;
			},
			locate: ({ target }) => {
				const at = target.indexOf("/");
				const slideId = target.slice(0, at);
				const node =
					slideId === active()?.id
						? stageNodes.get(target.slice(at + 1))?.node
						: undefined;
				if (node)
					return {
						box: node.getBoundingClientRect(),
						within: canvasArea.getBoundingClientRect(),
					};
				// Elsewhere, or nothing selected: mark the slide in the list.
				const thumb = nav.querySelector(
					`[data-slide-id="${CSS.escape(slideId)}"]`,
				);
				return thumb
					? {
							box: thumb.getBoundingClientRect(),
							within: nav.getBoundingClientRect(),
						}
					: null;
			},
		});
		// Someone invited to edit through a link sees no comments.
		if (!visitor) comments.ready();
	} catch (error) {
		destroy();
		throw error;
	}
	return { save: () => flush(true), destroy };
}
