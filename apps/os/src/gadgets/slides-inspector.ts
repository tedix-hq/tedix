import type {
	OsPresentationCanvasSlide,
	OsPresentationElement,
	OsPresentationLogo,
} from "@tedix/api-contract/schemas/os-output-presentation";
import { slideTone } from "@tedix/api-contract/utils/presentation-style";
import {
	OS_SLIDE_MAX_X,
	OS_SLIDE_MAX_Y,
	OS_SLIDE_MIN_X,
	OS_SLIDE_MIN_Y,
} from "@tedix/api-contract/utils/os-output-limits";
import {
	svgMarkupFromSource,
	svgSourceFromMarkup,
} from "../lib/slide-svg-markup";
import { updateElementGeometry } from "./slides-engine";
import { ELEMENT_NAMES, NO_TEXT, type SlidesContext } from "./slides-context";

type FieldOptions = {
	type?: string;
	min?: number;
	max?: number;
	step?: string;
	choices?: string[];
	multiline?: boolean;
	wide?: boolean;
};
/** What `chooseImage` targets to set the deck logo rather than an element. */
export const DECK_LOGO = "deck-logo";

export function hexColor(value: string | undefined, fallback: string) {
	const text = (value ?? "").trim();
	if (/^#[0-9a-f]{6}$/i.test(text)) return text.toLowerCase();
	if (/^#[0-9a-f]{3}$/i.test(text))
		return `#${[...text.slice(1)].map((digit) => digit + digit).join("")}`.toLowerCase();
	return fallback;
}

export function createSlidesInspector(ctx: SlidesContext) {
	const {
		state,
		inspector,
		properties,
		layers,
		button,
		context,
		linked,
		stored,
		canWrite,
		active,
		selected,
		selectedElements,
		selectOnly,
		toggleSelected,
		adding,
		updateSlide,
		updateElement,
		mutate,
		controls,
		render,
		commitText,
		chooseImage,
		message,
	} = ctx;
	let advancedOpen = false,
		inspectorKey = "",
		syncs: Array<() => void> = [];
	function field(
		parent: HTMLElement,
		label: string,
		get: () => string | number,
		set: (value: string) => void,
		options: FieldOptions = {},
	) {
		const wrapper = document.createElement("label");
		wrapper.textContent = label;
		if (options.wide || options.multiline) wrapper.className = "wide";
		const input = options.choices
			? document.createElement("select")
			: options.multiline
				? document.createElement("textarea")
				: document.createElement("input");
		input.setAttribute("aria-label", label);
		if (input instanceof HTMLSelectElement)
			for (const option of options.choices!) {
				const node = document.createElement("option");
				node.value = option;
				node.textContent = option;
				input.append(node);
			}
		if (input instanceof HTMLInputElement) {
			input.type = options.type ?? "text";
			if (options.min !== undefined) input.min = String(options.min);
			if (options.max !== undefined) input.max = String(options.max);
			if (options.step) input.step = options.step;
		}
		input.value = String(get());
		// A field someone is typing in keeps what they typed.
		syncs.push(() => {
			const value = String(get());
			if (document.activeElement !== input && input.value !== value)
				input.value = value;
		});
		input.onchange = () => {
			if (input instanceof HTMLInputElement && !input.checkValidity()) {
				message(`${label} is outside the allowed range.`, true, 5000);
				return;
			}
			set(input.value);
		};
		wrapper.append(input);
		parent.append(wrapper);
		return input;
	}
	/** A color as a swatch that opens the picker; `none` adds a way to clear it. */
	function colorField(
		parent: HTMLElement,
		label: string,
		get: () => string,
		set: (value: string) => void,
		none?: { label: string; value: string },
	) {
		const wrapper = document.createElement("label");
		wrapper.className = "slides-color wide";
		wrapper.textContent = label;
		const swatch = document.createElement("span");
		swatch.className = "slides-swatch";
		const fill = document.createElement("i");
		const input = document.createElement("input");
		input.type = "color";
		input.setAttribute("aria-label", label);
		const show = () => {
			const value = get();
			fill.style.background = "";
			fill.style.background = value || "transparent";
			if (document.activeElement !== input)
				input.value = hexColor(value, "#000000");
		};
		show();
		syncs.push(show);
		input.oninput = input.onchange = () => {
			if (input.value !== get()) set(input.value);
		};
		swatch.append(fill, input);
		// One click for the usual colors: black, gray, white and the
		// organization's tones; the swatch still opens any color.
		const palette = document.createElement("span");
		palette.className = "slides-palette";
		palette.setAttribute("role", "group");
		palette.setAttribute("aria-label", `${label} palette`);
		for (const [name, color] of paletteColors()) {
			const chip = document.createElement("button");
			chip.type = "button";
			chip.title = name;
			chip.dataset.color = hexColor(color, color);
			chip.setAttribute("aria-label", `${label}: ${name}`);
			chip.style.background = color;
			chip.onclick = (event) => {
				event.preventDefault();
				if (hexColor(get(), "") !== chip.dataset.color) set(color);
			};
			palette.append(chip);
		}
		const mark = () => {
			const current = hexColor(get(), "");
			for (const chip of palette.querySelectorAll("button"))
				chip.setAttribute(
					"aria-pressed",
					String(chip.dataset.color === current),
				);
		};
		mark();
		syncs.push(mark);
		if (none) {
			const clear = document.createElement("button");
			clear.type = "button";
			clear.textContent = none.label;
			clear.setAttribute("aria-label", `${label}: ${none.label}`);
			clear.onclick = (event) => {
				event.preventDefault();
				if (get() !== none.value) set(none.value);
			};
			wrapper.append(clear);
		}
		wrapper.append(swatch, palette);
		parent.append(wrapper);
	}
	function paletteColors(): Array<[string, string]> {
		const tone = (name: Parameters<typeof slideTone>[0]) =>
			slideTone(name, context.appearance).color;
		return [
			["Black", "#000000"],
			["Gray", "#747474"],
			["White", "#ffffff"],
			["Accent", tone("accent")],
			["Green", tone("success")],
			["Amber", tone("warning")],
			["Red", tone("danger")],
			["Blue", tone("info")],
		];
	}
	function buildInspector(element: OsPresentationElement | undefined) {
		syncs = [];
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
		if (!element) {
			const slide = <T>(read: (slide: OsPresentationCanvasSlide) => T) =>
				read(active()!);
			const edit = (
				make: (slide: OsPresentationCanvasSlide) => OsPresentationCanvasSlide,
				together = "",
			) =>
				mutate(() => {
					const current = active();
					if (current) updateSlide(make(current));
				}, together);
			field(
				basics,
				"Slide name",
				() => slide((row) => row.name),
				(value) =>
					edit((row) => ({
						...row,
						name: value.trim().slice(0, 200) || "Untitled slide",
					})),
				{ wide: true },
			);
			colorField(
				basics,
				"Background",
				() => slide((row) => row.background),
				(value) => edit((row) => ({ ...row, background: value }), "background"),
			);
			field(
				extras,
				"Background style",
				() => slide((row) => row.background),
				(value) => edit((row) => ({ ...row, background: value })),
				{ wide: true },
			);
			field(
				extras,
				"Background image",
				() => slide((row) => row.backgroundImage ?? ""),
				(value) =>
					stored(value, (source) =>
						edit((row) => ({ ...row, backgroundImage: source || undefined })),
					),
				{ wide: true },
			);
			field(
				extras,
				"Dot grid opacity",
				() => slide((row) => row.dotGridOpacity ?? 0),
				(value) => edit((row) => ({ ...row, dotGridOpacity: Number(value) })),
				{ type: "number", min: 0, max: 1, step: "0.05" },
			);
			colorField(
				extras,
				"Inset surface color",
				() => slide((row) => row.insetSurface?.color ?? ""),
				(value) =>
					edit(
						(row) => ({
							...row,
							insetSurface: value
								? {
										...row.insetSurface,
										color: value,
										inset: row.insetSurface?.inset ?? 24,
										radius: row.insetSurface?.radius ?? 8,
									}
								: undefined,
						}),
						"inset",
					),
				{ label: "None", value: "" },
			);
			// The deck logo: one image in a corner of every slide.
			const logo = document.createElement("button");
			logo.type = "button";
			logo.className = "wide";
			logo.textContent = state.deck?.logo
				? "Replace deck logo"
				: "Add deck logo";
			logo.disabled = !canWrite();
			logo.onclick = () => chooseImage(DECK_LOGO);
			basics.append(logo);
			if (state.deck?.logo) {
				const editLogo = (
					make: (current: OsPresentationLogo) => OsPresentationLogo | undefined,
				) =>
					mutate(() => {
						if (!state.deck?.logo) return;
						const next = make(state.deck.logo);
						state.deck = { ...state.deck, logo: next };
						if (!next) delete state.deck.logo;
					});
				field(
					basics,
					"Logo corner",
					() => state.deck?.logo?.position ?? "top-right",
					(value) =>
						editLogo((current) => ({
							...current,
							position: value as OsPresentationLogo["position"],
						})),
					{ choices: ["top-left", "top-right", "bottom-left", "bottom-right"] },
				);
				field(
					basics,
					"Logo on first slide",
					() => (state.deck?.logo?.showOnCover ? "show" : "hide"),
					(value) =>
						editLogo((current) => ({
							...current,
							showOnCover: value === "show",
						})),
					{ choices: ["hide", "show"] },
				);
				const remove = document.createElement("button");
				remove.type = "button";
				remove.className = "wide";
				remove.textContent = "Remove deck logo";
				remove.disabled = !canWrite();
				remove.onclick = () => editLogo(() => undefined);
				basics.append(remove);
			}
			for (const key of ["headingFont", "bodyFont"] as const)
				field(
					extras,
					key === "headingFont" ? "Deck heading font" : "Deck body font",
					() => state.deck?.theme?.[key] ?? "Arial, sans-serif",
					(value) =>
						mutate(() => {
							state.deck = {
								...state.deck!,
								theme: { ...state.deck!.theme, [key]: value },
							};
						}),
					{ wide: true },
				);
			return;
		}
		const type = element.type;
		const edit = (
			make: (element: OsPresentationElement) => OsPresentationElement,
			together = "",
		) =>
			mutate(() => {
				const current = selected();
				if (current) updateElement(make(current));
			}, together);
		const styleField = (
			parent: HTMLElement,
			label: string,
			key: keyof OsPresentationElement["style"],
			fallback: string | number,
			options?: FieldOptions,
		) =>
			field(
				parent,
				label,
				() => selected()?.style[key] ?? fallback,
				(value) =>
					edit((current) => ({
						...current,
						style: {
							...current.style,
							[key]: options?.type === "number" ? Number(value) : value,
						},
					})),
				options,
			);
		const styleColor = (
			label: string,
			key: "color" | "background" | "borderColor",
			fallback: string,
			none?: { label: string; value: string },
		) =>
			colorField(
				basics,
				label,
				() => selected()?.style[key] ?? fallback,
				(value) =>
					edit(
						(current) => ({
							...current,
							style: { ...current.style, [key]: value },
						}),
						`color:${key}`,
					),
				none,
			);
		const propsField = (
			label: string,
			key: keyof NonNullable<OsPresentationElement["props"]>,
			fallback: string,
			choices?: string[],
		) =>
			field(
				basics,
				label,
				() => String(selected()?.props?.[key] ?? fallback),
				(value) =>
					edit((current) => ({
						...current,
						props: { ...current.props, [key]: value },
					})),
				choices ? { choices, wide: true } : { wide: true },
			);
		// Each type shows only the fields that change how it looks.
		const textual = !NO_TEXT.includes(type);
		const lettered = textual || type === "logo";
		const framed = type !== "arrow" && type !== "divider";
		if (textual || type === "image" || type === "svg")
			field(
				basics,
				textual ? "Text" : "Alt text",
				() => selected()?.text ?? "",
				(value) => edit((current) => ({ ...current, text: value })),
				{ multiline: textual },
			);
		if (type === "shape")
			propsField("Shape", "kind", "rectangle", ["rectangle", "ellipse"]);
		if (type === "card")
			field(
				basics,
				"Top stripe",
				() => (selected()?.props?.topStripe ? "on" : "off"),
				(value) =>
					edit((current) => ({
						...current,
						props: { ...current.props, topStripe: value === "on" || undefined },
					})),
				{ choices: ["off", "on"] },
			);
		if (type === "tonePill" || type === "label")
			propsField("Tone", "tone", type === "tonePill" ? "neutral" : "", [
				...(type === "label" ? [""] : []),
				"neutral",
				"accent",
				"success",
				"warning",
				"danger",
				"info",
			]);
		if (type === "card" || type === "box") {
			for (const key of ["eyebrow", "title", "body"] as const)
				propsField(`Card ${key}`, key, "");
			propsField("Tone", "tone", "neutral", [
				"neutral",
				"accent",
				"success",
				"warning",
				"danger",
				"info",
			]);
		}
		if (type === "title")
			field(
				basics,
				"Highlight words (comma list)",
				() => (selected()?.props?.highlight ?? []).join(", "),
				(value) => {
					const words = value
						.split(",")
						.map((word) => word.trim())
						.filter(Boolean)
						.slice(0, 100);
					edit((current) => ({
						...current,
						props: {
							...current.props,
							highlight: words.length ? words : undefined,
						},
					}));
				},
				{ wide: true },
			);
		if (type === "bullet")
			field(
				basics,
				"Bullet spacing",
				() => (selected()?.props?.compact ? "compact" : "normal"),
				(value) =>
					edit((current) => ({
						...current,
						props: {
							...current.props,
							compact: value === "compact" || undefined,
						},
					})),
				{ choices: ["normal", "compact"], wide: true },
			);
		if (type === "arrow") {
			propsField("Arrow label", "label", "");
			colorField(
				basics,
				"Line color",
				() => selected()?.props?.color ?? selected()?.style.color ?? "#737373",
				(value) =>
					edit(
						(current) => ({
							...current,
							props: { ...current.props, color: value },
						}),
						"color:arrow",
					),
			);
			field(
				basics,
				"Line",
				() => (selected()?.props?.dashed ? "dashed" : "solid"),
				(value) =>
					edit((current) => ({
						...current,
						props: {
							...current.props,
							dashed: value === "dashed" || undefined,
						},
					})),
				{ choices: ["solid", "dashed"] },
			);
			field(
				basics,
				"Line width",
				() => selected()?.props?.strokeWidth ?? 2,
				(value) =>
					edit((current) => ({
						...current,
						props: { ...current.props, strokeWidth: Number(value) },
					})),
				{ type: "number", min: 0.5, max: 24, step: "0.5" },
			);
		}
		if (type === "image" || type === "svg" || type === "logo") {
			const replace = document.createElement("button");
			replace.type = "button";
			replace.className = "wide";
			replace.textContent = selected()?.src ? "Replace image" : "Add image";
			replace.disabled = !canWrite();
			replace.onclick = () => chooseImage(element.id);
			basics.append(replace);
		}
		if (type === "image" || type === "svg")
			styleField(basics, "Image fit", "fit", "contain", {
				choices: ["contain", "cover"],
				wide: true,
			});
		if (lettered) {
			styleField(basics, "Font size", "fontSize", 24, {
				type: "number",
				min: 8,
				max: 180,
			});
			styleField(basics, "Font weight", "fontWeight", "normal", {
				choices: ["light", "normal", "medium", "semibold", "bold"],
			});
		}
		if (textual) {
			styleField(basics, "Text alignment", "textAlign", "left", {
				choices: ["left", "center", "right"],
			});
			styleField(basics, "Vertical alignment", "verticalAlign", "top", {
				choices: ["top", "middle", "bottom"],
			});
		}
		if (lettered) styleColor("Text color", "color", "#111111");
		if (type === "divider") styleColor("Color", "background", "#d4d4d4");
		else if (type !== "arrow")
			styleColor("Fill", "background", "transparent", {
				label: "None",
				value: "transparent",
			});
		if (framed) {
			styleColor("Border color", "borderColor", "#000000");
			styleField(basics, "Border width", "borderWidth", 0, {
				type: "number",
				min: 0,
				max: 24,
			});
			styleField(basics, "Corner radius", "borderRadius", 0, {
				type: "number",
				min: 0,
				max: 200,
			});
		}
		styleField(basics, "Opacity", "opacity", 1, {
			type: "number",
			min: 0,
			max: 1,
			step: "0.05",
		});
		for (const [label, key] of [
			["X", "x"],
			["Y", "y"],
			["Width", "width"],
			["Height", "height"],
		] as const)
			field(
				extras,
				label,
				() => selected()?.[key] ?? 0,
				(value) =>
					edit((current) =>
						updateElementGeometry(current, { [key]: Number(value) }),
					),
				{
					type: "number",
					min:
						key === "width" || key === "height"
							? 1
							: key === "x"
								? OS_SLIDE_MIN_X
								: OS_SLIDE_MIN_Y,
					max:
						key === "x"
							? OS_SLIDE_MAX_X
							: key === "y"
								? OS_SLIDE_MAX_Y
								: key === "width"
									? OS_SLIDE_MAX_X - OS_SLIDE_MIN_X
									: OS_SLIDE_MAX_Y - OS_SLIDE_MIN_Y,
				},
			);
		if (textual)
			field(
				extras,
				"Text height",
				() => (selected()?.props?.autoHeight ? "fits text" : "fixed"),
				(value) =>
					edit((current) => ({
						...current,
						props: {
							...current.props,
							autoHeight: value === "fits text" || undefined,
						},
					})),
				{ choices: ["fits text", "fixed"], wide: true },
			);
		if (lettered)
			styleField(extras, "Font family", "fontFamily", "Arial, sans-serif", {
				wide: true,
			});
		styleField(extras, "Rotation", "rotation", 0, {
			type: "number",
			min: -360,
			max: 360,
		});
		if (textual) {
			styleField(extras, "Padding", "padding", 0, {
				type: "number",
				min: 0,
				max: 200,
			});
			styleField(extras, "Line height", "lineHeight", 1.3, {
				type: "number",
				min: 0.1,
				max: 10,
				step: "0.1",
			});
			styleField(extras, "Letter spacing", "letterSpacing", 0, {
				type: "number",
				min: -50,
				max: 100,
				step: "0.5",
			});
		}
		if (type === "image" || type === "svg")
			field(
				extras,
				"Image source",
				() => selected()?.src ?? "",
				(value) =>
					stored(value, (src) => edit((current) => ({ ...current, src }))),
				{ wide: true },
			);
		if (type === "svg")
			field(
				extras,
				"SVG markup",
				() =>
					svgMarkupFromSource(linked.copy(selected()?.src) ?? selected()?.src),
				(value) => {
					const result = svgSourceFromMarkup(value);
					if (result.ok)
						stored(result.src ?? "", (src) =>
							edit((current) => ({ ...current, src: src || undefined })),
						);
					else message(result.error, true, 5000);
				},
				{ multiline: true },
			);
		if (type === "arrow")
			for (const point of ["from", "to"] as const)
				for (const axis of ["x", "y"] as const)
					field(
						extras,
						`${point === "from" ? "Start" : "End"} ${axis.toUpperCase()}`,
						() => {
							const current = selected();
							return (
								current?.props?.[point]?.[axis] ??
								(axis === "x" ? current?.x : current?.y) ??
								0
							);
						},
						(value) =>
							edit((current) => ({
								...current,
								props: {
									...current.props,
									[point]: {
										...(current.props?.[point] ?? {
											x: current.x,
											y: current.y,
										}),
										[axis]: Number(value),
									},
								},
							})),
						{
							type: "number",
							min: axis === "x" ? OS_SLIDE_MIN_X : OS_SLIDE_MIN_Y,
							max: axis === "x" ? OS_SLIDE_MAX_X : OS_SLIDE_MAX_Y,
						},
					);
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
				syncs = [];
				const heading = document.createElement("h2");
				heading.textContent = `${several} elements`;
				const hint = document.createElement("p");
				hint.className = "slides-hint";
				hint.textContent =
					"Drag them, nudge them with the arrow keys, or delete them together. Select one element to format it.";
				properties.replaceChildren(heading, hint);
			} else if (slide) buildInspector(element);
			else {
				syncs = [];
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
	return { paletteColors, renderInspector, setInspector, resetInspector };
}
