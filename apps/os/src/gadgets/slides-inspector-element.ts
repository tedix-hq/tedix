import {
	supportsSlideLink,
	type OsPresentationElement,
} from "@tedix/api-contract/schemas/os-output-presentation";
import { externalWorkbookLink as externalLink } from "@tedix/api-contract/utils/workbook-links";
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
import type { SlidesContext } from "./slides-context";
import { updateElementGeometry } from "./slides-engine";
import {
	createElementFieldBuilders,
	type EditElement,
} from "./slides-inspector-element-fields";
import type { InspectorFields } from "./slides-inspector-fields";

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
	fields: InspectorFields,
	basics: HTMLElement,
	extras: HTMLElement,
	element: OsPresentationElement,
) {
	const { field } = fields;
	const type = element.type;
	const snapshot = element.props?.sheetChartSnapshot;
	const sheetChart = Boolean(element.props?.sheetChart || snapshot);
	const edit: EditElement = (make, together = "") =>
		mutate(() => {
			const current = selected();
			if (current) updateElement(make(current));
		}, together);
	const {
		buildContentFields,
		buildBasicStyleFields,
		buildAdvancedStyleFields,
	} = createElementFieldBuilders(type, selected, edit, fields, basics, extras);

	buildContentFields();
	if (supportsSlideLink(type))
		field(
			basics,
			"Link address",
			() => selected()?.link ?? "",
			(value) => {
				const address = value.trim();
				const link = externalLink(address);
				if (address && !link) {
					message("Use an http, https or mailto address.", true, 5000);
					return;
				}
				edit((current) => ({ ...current, link }));
			},
			{ wide: true },
		);
	if (snapshot) {
		const description = document.createElement("p");
		description.textContent = "Sheet chart snapshot · Last saved values";
		basics.append(description);
	}
	if (!sheetChart && (type === "image" || type === "svg" || type === "logo")) {
		const replace = document.createElement("button");
		replace.type = "button";
		replace.className = "wide";
		replace.textContent = selected()?.src ? "Replace image" : "Add image";
		replace.disabled = !canWrite();
		replace.onclick = () => chooseImage(element.id);
		basics.append(replace);
	}
	buildBasicStyleFields();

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
	buildAdvancedStyleFields();

	if (!sheetChart && (type === "image" || type === "svg"))
		field(
			extras,
			"Image source",
			() => selected()?.src ?? "",
			(value) =>
				stored(value, (src) => edit((current) => ({ ...current, src }))),
			{ wide: true },
		);
	if (type === "svg" && !sheetChart)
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
