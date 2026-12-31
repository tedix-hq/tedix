import type {
	OsPresentationCanvasSlide,
	OsPresentationDeck,
	OsPresentationElement,
	OsPresentationLogo,
} from "@tedix/api-contract/schemas/os-output-presentation";
import { externalWorkbookLink as externalLink } from "@tedix/api-contract/utils/workbook-links";
import {
	slideArrowEndpoints,
	slideConnectorElements,
	slideDeckLogo,
	slideElementBox,
	slideElementStyle,
	slideThemeFontFamily,
} from "@tedix/api-contract/utils/presentation-style";
import { loadEditorFont } from "./editor-font";
import type { SlidesContext, Handle } from "./slides-context";
import { ELEMENT_NAMES } from "./slides-context";

const HANDLES: Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];

/** Replay a CSS animation on a node by removing and re-adding its class. */
export function restart(node: HTMLElement, name: string) {
	node.classList.remove(name);
	void node.offsetWidth;
	node.classList.add(name);
}

/**
 * The editor's slide stage: the element nodes on the canvas, their resize
 * grips and the background. It repaints only what changed.
 */
export function createSlidesStage(ctx: SlidesContext) {
	const { state, stage, guides, selbar, stageNodes, linked, context } = ctx;
	let stageSlideId: string | undefined,
		stageSlide: OsPresentationCanvasSlide | undefined,
		stageTheme: OsPresentationDeck["theme"],
		stageIndex: number | undefined,
		stageLogo: OsPresentationLogo | undefined,
		stageBackground: HTMLElement | undefined;

	/** The deck logo this slide shows, if any. */
	const indexOf = (slide: OsPresentationCanvasSlide) =>
		state.deck?.slides.findIndex(({ id }) => id === slide.id) ?? 0;
	const logoOf = (slide: OsPresentationCanvasSlide) =>
		slideDeckLogo(state.deck, indexOf(slide));
	const appearance = () => ({
		...context.appearance,
		slideColors: state.deck?.theme,
	});
	const brandOf = (slide: OsPresentationCanvasSlide) => ({
		theme: state.deck?.theme,
		index: indexOf(slide),
	});
	const elementLabel = (element: OsPresentationElement) => {
		const name = element.props?.sheetChartSnapshot
			? "Sheet chart snapshot (last saved values)"
			: element.props?.arrowhead === "none" && element.type === "arrow"
				? "Line"
				: ELEMENT_NAMES[element.type];
		return `${name}: ${(element.text || element.props?.title || "Visual").slice(0, 80)}`;
	};

	function cssBox(node: HTMLElement, element: OsPresentationElement) {
		const next = slideElementStyle(
			element,
			"canvas",
			appearance(),
			state.deck?.theme,
		) as Record<string, string | number | undefined>;
		const target = node.style as unknown as Record<string, string>;
		// Nodes are reused, so a value that went away has to be cleared.
		for (const key in next)
			target[key] = next[key] === undefined ? "" : String(next[key]);
		loadEditorFont(
			ctx.bridge,
			ctx.slot,
			slideThemeFontFamily(element, state.deck?.theme),
		);
	}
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
		linked.background(
			background,
			slide,
			appearance(),
			logoOf(slide),
			brandOf(slide),
		);
		container.append(background);
		const presenting = container === ctx.presentStage;
		for (const element of slideConnectorElements(slide.elements)) {
			const link = presenting && externalLink(element.link);
			const node = document.createElement("div");
			node.className = "slides-element";
			node.dataset.elementId = element.id;
			cssBox(node, element);
			linked.element(node, element, appearance(), presenting);
			if (link) {
				const anchor = document.createElement("a");
				anchor.className = "slides-element-link";
				anchor.href = link;
				anchor.title = link;
				anchor.setAttribute("aria-label", element.text || link);
				node.prepend(anchor);
			}
			for (const anchor of node.querySelectorAll<HTMLAnchorElement>(
				"a[href]",
			)) {
				anchor.onclick = (event) => {
					event.preventDefault();
					event.stopPropagation();
					void ctx.bridge
						.call("app.openLink", {
							url: anchor.getAttribute("href")!,
							newTab: true,
						})
						.catch(() => ctx.message("This link could not be opened.", true));
				};
			}
			container.append(node);
		}
	}

	function stageNode(id: string) {
		const node = document.createElement("div");
		node.className = "slides-element";
		node.dataset.elementId = id;
		node.tabIndex = 0;
		node.setAttribute("role", "button");
		node.onpointerdown = (event) => ctx.beginPointer(event, id, null);
		node.ondblclick = (event) => {
			const element = ctx.active()?.elements.find((row) => row.id === id);
			if (
				element?.src &&
				["image", "svg", "logo"].includes(element.type) &&
				ctx.canWrite()
			) {
				ctx.selectOnly(id);
				state.croppingId = id;
				ctx.render();
				return;
			}
			const cell = (event.target as HTMLElement).closest<HTMLElement>(
				"[data-table-cell]",
			);
			if (cell) ctx.editTable(id, cell.dataset.tableCell);
			else ctx.beginText(id, ctx.partAt(event));
		};
		node.onanimationend = () => node.classList.remove("fresh");
		node.onkeydown = (event) => {
			if (event.target !== node) return;
			if (event.key === "F2") {
				event.preventDefault();
				event.stopPropagation();
				if (node.querySelector("img") && ctx.canWrite()) {
					ctx.selectOnly(id);
					state.croppingId = id;
					ctx.render();
				} else if (node.querySelector("[data-table-cell]")) ctx.editTable(id);
				else ctx.beginText(id);
			} else if (
				(event.key === "Enter" || event.key === " ") &&
				!(state.selection.size === 1 && state.selection.has(id))
			) {
				// Enter on the element that is already selected opens Format.
				event.preventDefault();
				event.stopPropagation();
				ctx.selectOnly(id);
				ctx.render();
			}
		};
		return node;
	}
	function addHandles(node: HTMLElement, element: OsPresentationElement) {
		// An arrow is moved by its two ends; everything else by its box.
		const arrow = element.type === "arrow";
		const line = element.props?.arrowhead === "none" ? "line" : "arrow";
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
					? `Move ${line} start`
					: handle === "to"
						? `Move ${line} end`
						: "Resize element",
			);
			if (ends && (handle === "from" || handle === "to")) {
				grip.title =
					"Drag onto a shape to attach. Hold Alt to keep this end free.";
				grip.style.left = `${((ends[handle].x - box.x) / box.width) * 100}%`;
				grip.style.top = `${((ends[handle].y - box.y) / box.height) * 100}%`;
			}
			grip.disabled = !ctx.canWrite();
			grip.onpointerdown = (event) =>
				ctx.beginPointer(event, element.id, handle);
			node.append(grip);
		}
	}
	/** Bring the stage in line with the current slide, touching only what changed. */
	function renderStage(elements?: readonly OsPresentationElement[]) {
		const slide = ctx.active();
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
		const restyle = stageTheme !== state.deck?.theme;
		if (
			stageSlide !== slide ||
			stageLogo !== logoOf(slide) ||
			restyle ||
			stageIndex !== indexOf(slide)
		) {
			stageLogo = logoOf(slide);
			stageIndex = indexOf(slide);
			linked.background(
				stageBackground,
				slide,
				appearance(),
				stageLogo,
				brandOf(slide),
			);
		}
		const keep = new Set<string>();
		let previous: Element = stageBackground;
		for (const element of slideConnectorElements(elements ?? slide.elements)) {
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
				linked.element(node, element, appearance());
				node.setAttribute("aria-label", elementLabel(element));
				entry.element = element;
			}
			if (previous.nextSibling !== node) previous.after(node);
			previous = node;
			const chosen = state.selection.has(element.id),
				// Resize handles belong to a single selected element.
				resizable = chosen && state.selection.size === 1 && !typing;
			node.classList.toggle("selected", chosen);
			const cropping =
				resizable && ctx.canWrite() && state.croppingId === element.id;
			node.classList.toggle("cropping", cropping);
			node.setAttribute("aria-pressed", String(chosen));
			const grips = node.querySelector(":scope > .slides-resize");
			if (resizable && !grips) {
				addHandles(node, element);
				// On a low or narrow box finger-sized handles would cover each
				// other and the text; its corners are enough.
				const scale = stage.getBoundingClientRect().height / 675;
				node.classList.toggle("low", element.height * scale < 56);
				node.classList.toggle("slim", element.width * scale < 56);
			} else if (!resizable && grips)
				node
					.querySelectorAll(":scope > .slides-resize")
					.forEach((grip) => grip.remove());
			if (resizable && element.type !== "arrow")
				for (const grip of node.querySelectorAll(".slides-resize"))
					grip.setAttribute(
						"aria-label",
						cropping ? "Zoom picture crop" : "Resize element",
					);
			if (state.fresh.delete(element.id)) node.classList.add("fresh");
		}
		for (const [id, entry] of stageNodes)
			if (!keep.has(id)) {
				entry.node.remove();
				stageNodes.delete(id);
			}
		stageSlide = slide;
		stageTheme = state.deck?.theme;
	}

	return {
		logoOf,
		paintCanvas,
		renderStage,
	};
}
