import { slideTone } from "@tedix/api-contract/utils/presentation-style";
import type { SlidesContext } from "./slides-context";
import { mergeSlideText } from "./slides-text-merge";

export type FieldOptions = {
	type?: string;
	min?: number;
	max?: number;
	step?: string;
	choices?: string[];
	multiline?: boolean;
	wide?: boolean;
};

export function hexColor(value: string | undefined, fallback: string) {
	const text = (value ?? "").trim();
	if (/^#[0-9a-f]{6}$/i.test(text)) return text.toLowerCase();
	if (/^#[0-9a-f]{3}$/i.test(text))
		return `#${[...text.slice(1)].map((digit) => digit + digit).join("")}`.toLowerCase();
	return fallback;
}

export function createInspectorFields(
	{ context, message }: Pick<SlidesContext, "context" | "message">,
	syncs: Array<() => void>,
) {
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
		let shown = (input.value = String(get()));
		// A field someone is typing in keeps what they typed.
		syncs.push(() => {
			if (document.activeElement === input && input.value !== shown) return;
			const value = String(get());
			if (input.value !== value) input.value = value;
			shown = input.value;
		});
		input.onchange = () => {
			if (input instanceof HTMLInputElement && !input.checkValidity()) {
				message(`${label} is outside the allowed range.`, true, 5000);
				return;
			}
			// Someone else may have written in the same text meanwhile.
			set(
				options.multiline
					? mergeSlideText(shown, input.value, String(get()))
					: input.value,
			);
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
	return { field, colorField, paletteColors };
}

export type InspectorFields = Pick<
	ReturnType<typeof createInspectorFields>,
	"field" | "colorField"
>;
