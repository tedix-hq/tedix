import type { OsPresentationElement } from "@tedix/api-contract/schemas/os-output-presentation";
import { germanCopy } from "@/shared/os-copy-de";
import { editorIcon } from "./editor-icons";
import { groupBox } from "./slides-pointer";
import { hexColor } from "./slides-inspector-fields";
import { NO_TEXT, type SlidesContext } from "./slides-context";

/** Font sizes ⌘⇧. and ⌘⇧, step through. */
const TYPE_SCALE = [
	10, 12, 14, 16, 17, 19, 22, 24, 28, 32, 36, 42, 48, 58, 64, 72, 84, 96, 120,
];

/** The floating bar above a selection on the slide, with its actions. */
export function createSlidesSelbar(
	ctx: SlidesContext,
	refreshChart?: (element: OsPresentationElement) => void,
) {
	const { state, selbar } = ctx;

	/** Rebuild the floating bar for the current selection, above it on the slide. */
	function renderSelbar() {
		const chosen = ctx.selectedElements();
		if (!chosen.length || !ctx.canWrite() || state.editing || state.pointer) {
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
		) => ctx.mutate(() => ctx.updateElements(targets.map(make)), together);
		const chips = (
			targets: OsPresentationElement[],
			key: "color" | "background",
		) =>
			ctx
				.paletteColors()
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
			tool("Format", "Format", () => ctx.setInspector(true, true)),
		];
		if (one?.type === "table")
			parts.push(tool("Edit table", "Edit table", () => ctx.editTable(one.id)));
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
		if (one?.props?.sheetChart && refreshChart) {
			const label = germanCopy("Refresh chart", "Diagramm aktualisieren");
			parts.push(
				gap(),
				tool(label, label, () => refreshChart(one)),
			);
		}
		if (
			one &&
			!one.props?.sheetChart &&
			!one.props?.sheetChartSnapshot &&
			(one.type === "image" || one.type === "svg" || one.type === "logo")
		)
			parts.push(
				gap(),
				tool(one.src ? "Replace image" : "Add image", editorIcon("image"), () =>
					ctx.chooseImage(one.id),
				),
			);
		if (chosen.length === 1 && ctx.canComment())
			parts.push(gap(), tool("Comment", editorIcon("comment"), ctx.comment));
		parts.push(
			gap(),
			tool("Duplicate", editorIcon("copy"), () =>
				ctx.elementAction("duplicate"),
			),
		);
		if (one)
			parts.push(
				tool("Bring forward", editorIcon("front"), () =>
					ctx.elementAction("forward"),
				),
				tool("Send backward", editorIcon("back"), () =>
					ctx.elementAction("backward"),
				),
			);
		parts.push(
			tool("Delete", editorIcon("trash"), () => ctx.elementAction("delete")),
		);
		if (one?.src && ["image", "svg", "logo"].includes(one.type)) {
			if (state.croppingId === one.id) {
				const zoom = document.createElement("input");
				zoom.type = "range";
				zoom.min = "1";
				zoom.max = "5";
				zoom.step = "0.05";
				zoom.value = String(one.props?.cropZoom ?? 1);
				zoom.setAttribute("aria-label", "Crop zoom");
				const resumeZoom =
					document.activeElement?.getAttribute("aria-label") === "Crop zoom";
				zoom.onchange = () =>
					ctx.mutate(
						() =>
							ctx.updateElement({
								...one,
								props: { ...one.props, cropZoom: Number(zoom.value) },
							}),
						"crop-zoom",
					);
				const reset = tool("Reset crop", "Reset crop", () =>
					ctx.mutate(() => {
						const props = { ...one.props };
						delete props.cropZoom;
						delete props.focalPoint;
						ctx.updateElement({ ...one, props });
						ctx.stage.focus();
					}),
				);
				reset.disabled = !one.props?.cropZoom && !one.props?.focalPoint;
				const done = tool("Done cropping", "Done", () => {
					state.croppingId = undefined;
					ctx.render();
					ctx.stage.focus();
				});
				selbar.replaceChildren(zoom, reset, done);
				if (resumeZoom) zoom.focus({ preventScroll: true });
			} else {
				selbar.replaceChildren(
					tool("Crop picture", "Crop", () => {
						state.croppingId = one.id;
						ctx.render();
						ctx.stage.focus();
					}),
					...parts,
				);
			}
		} else selbar.replaceChildren(...parts);
		// Above the selection, or below it when it touches the top of the slide.
		// One that fills the height has no room below either: it goes inside.
		const box = groupBox(chosen);
		const below = box.y < 70;
		const inside = below && box.y + box.height > 605;
		selbar.dataset.side = below ? "below" : "above";
		selbar.style.left = `${((box.x + box.width / 2) / 1200) * 100}%`;
		selbar.style.top = `${((below && !inside ? box.y + box.height : Math.max(0, box.y)) / 675) * 100}%`;
		selbar.hidden = false;
	}
	/** Step the selected text's font size along the type scale, as one undo step. */
	function stepFontSize(by: 1 | -1) {
		const along = (current: number) =>
			by > 0
				? (TYPE_SCALE.find((size) => size > current) ?? TYPE_SCALE.at(-1)!)
				: ([...TYPE_SCALE].reverse().find((size) => size < current) ??
					TYPE_SCALE[0]!);
		const texts = ctx
			.selectedElements()
			.filter((element) => !NO_TEXT.includes(element.type));
		if (!texts.length || !ctx.canWrite()) return;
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
		ctx.mutate(
			() => ctx.updateElements(next),
			`font-size:${[...state.selection].join()}`,
		);
	}

	return { renderSelbar, stepFontSize };
}
