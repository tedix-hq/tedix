import type { OsPresentationElement } from "@tedix/api-contract/schemas/os-output-presentation";
import { NO_TEXT, type SlidesContext } from "./slides-context";
import type { FieldOptions, InspectorFields } from "./slides-inspector-fields";

export type EditElement = (
	make: (element: OsPresentationElement) => OsPresentationElement,
	together?: string,
) => void;

export function createElementFieldBuilders(
	type: OsPresentationElement["type"],
	selected: SlidesContext["selected"],
	edit: EditElement,
	{ field, colorField }: InspectorFields,
	basics: HTMLElement,
	extras: HTMLElement,
) {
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

	function buildContentFields() {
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
			propsField("Label", "label", "");
			field(
				basics,
				"End",
				() => (selected()?.props?.arrowhead === "none" ? "plain" : "arrow"),
				(value) =>
					edit((current) => ({
						...current,
						props: {
							...current.props,
							arrowhead: value === "plain" ? "none" : undefined,
						},
					})),
				{ choices: ["arrow", "plain"] },
			);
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
	}

	function buildBasicStyleFields() {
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
	}

	function buildAdvancedStyleFields() {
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
	}

	return {
		buildContentFields,
		buildBasicStyleFields,
		buildAdvancedStyleFields,
	};
}
