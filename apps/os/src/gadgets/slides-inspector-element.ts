import type { OsPresentationElement } from "@tedix/api-contract/schemas/os-output-presentation";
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
import { NO_TEXT, type SlidesContext } from "./slides-context";
import type { FieldOptions, InspectorFields } from "./slides-inspector-fields";

export function buildElementFields(
	{
		canWrite,
		chooseImage,
		linked,
		message,
		mutate,
		selected,
		stored,
		updateElement,
	}: SlidesContext,
	{ field, colorField }: InspectorFields,
	basics: HTMLElement,
	extras: HTMLElement,
	element: OsPresentationElement,
) {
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
