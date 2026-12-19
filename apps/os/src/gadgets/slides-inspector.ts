import type { OsPresentationElement } from "@tedix/api-contract/schemas/os-output-presentation";
import { ELEMENT_NAMES, type SlidesContext } from "./slides-context";
import { buildDeckFields } from "./slides-inspector-deck";
import { buildElementFields } from "./slides-inspector-element";
import { createInspectorFields } from "./slides-inspector-fields";

export function createSlidesInspector(ctx: SlidesContext) {
	const {
		state,
		inspector,
		properties,
		layers,
		button,
		active,
		selected,
		selectedElements,
		selectOnly,
		toggleSelected,
		adding,
		controls,
		render,
		commitText,
	} = ctx;
	let advancedOpen = false;
	let inspectorKey = "";
	const syncs: Array<() => void> = [];
	const fields = createInspectorFields(ctx, syncs);

	function buildInspector(element: OsPresentationElement | undefined) {
		syncs.length = 0;
		properties.replaceChildren();
		const heading = document.createElement("h2");
		heading.textContent = element ? ELEMENT_NAMES[element.type] : "Slide";
		const basics = document.createElement("div");
		basics.className = "slides-fields";
		const advanced = document.createElement("details");
		advanced.className = "slides-advanced";
		advanced.open = advancedOpen;
		advanced.ontoggle = () => {
			advancedOpen = advanced.open;
		};
		const summary = document.createElement("summary");
		summary.textContent = "Advanced";
		const extras = document.createElement("div");
		extras.className = "slides-fields";
		advanced.append(summary, extras);
		properties.append(heading, basics, advanced);
		if (element) buildElementFields(ctx, fields, basics, extras, element);
		else buildDeckFields(ctx, fields, basics, extras);
	}
	/** Refresh the Format panel; its fields are rebuilt only when the selection changes. */
	function renderInspector() {
		if (!state.inspectorOpen) return;
		const slide = active(),
			element = selected(),
			several = selectedElements().length;
		const key = !slide
			? ""
			: element
				? `element:${element.id}:${element.type}`
				: several > 1
					? `several:${slide.id}:${several}`
					: // The slide panel changes with the deck logo's controls.
						`slide:${slide.id}:${state.deck?.logo ? "logo" : ""}`;
		if (key !== inspectorKey) {
			inspectorKey = key;
			if (slide && !element && several > 1) {
				syncs.length = 0;
				const heading = document.createElement("h2");
				heading.textContent = `${several} elements`;
				const hint = document.createElement("p");
				hint.className = "slides-hint";
				hint.textContent =
					"Drag them, nudge them with the arrow keys, or delete them together. Select one element to format it.";
				properties.replaceChildren(heading, hint);
			} else if (slide) buildInspector(element);
			else {
				syncs.length = 0;
				properties.replaceChildren();
			}
		} else for (const sync of syncs) sync();
		const rows = [...(slide?.elements ?? [])].reverse();
		const existing = Array.from(layers.children) as HTMLButtonElement[];
		rows.forEach((row, index) => {
			const item = existing[index] ?? document.createElement("button");
			const label = `${ELEMENT_NAMES[row.type]} · ${(row.text || row.props?.title || "Untitled").slice(0, 36)}`;
			if (item.textContent !== label) item.textContent = label;
			item.setAttribute("aria-pressed", String(state.selection.has(row.id)));
			item.onclick = (event) => {
				commitText();
				if (adding(event)) toggleSelected(row.id);
				else selectOnly(row.id);
				render();
			};
			if (!existing[index]) layers.append(item);
		});
		existing.slice(rows.length).forEach((item) => item.remove());
	}
	function setInspector(open: boolean, focus = false) {
		state.inspectorOpen = open;
		inspector.dataset.open = String(open);
		button("format").setAttribute("aria-expanded", String(open));
		if (!open) return;
		renderInspector();
		controls();
		if (focus)
			properties
				.querySelector<HTMLElement>("input,select,textarea")
				?.focus({ preventScroll: true });
	}
	function resetInspector() {
		inspectorKey = "";
		properties.replaceChildren();
		layers.replaceChildren();
	}
	return {
		paletteColors: fields.paletteColors,
		renderInspector,
		setInspector,
		resetInspector,
	};
}
