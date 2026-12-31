import {
	presentationSlideTextLength,
	OsSlideSheetSourceSchema,
	OsSlideSheetValuesSchema,
	type OsPresentationElement,
	type OsSlideSheetSource,
	type OsSlideSheetValues,
} from "@tedix/api-contract/schemas/os-output-presentation";
import {
	OS_SLIDE_MAX_ELEMENTS,
	OS_SLIDE_MAX_TEXT_CHARS,
} from "@tedix/api-contract/utils/os-output-limits";
import { withSlideSheetValues } from "@tedix/api-contract/utils/slide-sheet-values";
import {
	readSheetClipboard,
	type SheetClipboard,
} from "./office-sheet-clipboard";
import * as z from "zod";
import type { SlidesContext } from "./slides-context";
import { newSlideElement } from "./slides-engine";
import { sheetTableElement } from "./slides-tables";

type PasteMode = "linked" | "once";
const clipboardPayload = z
	.object({
		source: OsSlideSheetSourceSchema,
		values: OsSlideSheetValuesSchema,
	})
	.refine(({ source, values }) => source.kind === values.kind);
type SheetRead =
	| {
			status: "ready";
			label: string;
			values: OsSlideSheetValues;
			proof?: string;
	  }
	| { status: "missing" | "unavailable" | "error" };

const sourceKey = (source: OsSlideSheetSource, proof: string) =>
	JSON.stringify([
		source.outputId,
		source.sheetId,
		source.kind,
		source.kind === "chart" ? source.chartId : source.range,
		proof,
	]);

export function createSlidesSheetLinks(ctx: SlidesContext, canLink: boolean) {
	const { bridge, root, stage, state } = ctx;
	const panel = ctx.find("#sheet-links");
	const details = ctx.find("#sheet-link-details");
	const refreshButton = ctx.button("refresh-sheet-links");
	const paste = ctx.find("#sheet-paste");
	const link = ctx.button("paste-linked");
	const once = ctx.button("paste-once");
	let pending: (SheetClipboard & { slideId: string }) | undefined;
	let preference: PasteMode = "linked";
	let chosePreference = false;
	const known = new Map<string, { label: string; at?: number }>();
	let refreshing = false;

	if (canLink && ctx.editable)
		void bridge
			.call<PasteMode | null>("slides.sheetChart.pastePreference")
			.then((saved) => {
				if (!chosePreference && saved === "once") preference = saved;
				paintPreference();
			})
			.catch(() => undefined);

	function paintPreference() {
		link.classList.toggle("primary", preference === "linked");
		once.classList.toggle("primary", preference === "once");
	}

	async function read(
		source: OsSlideSheetSource,
		proof?: string,
	): Promise<SheetRead> {
		if (!canLink) return { status: "unavailable" };
		try {
			return await bridge.call<SheetRead>("slides.sheetChart.values", {
				source,
				proof,
			});
		} catch {
			return { status: "error" };
		}
	}

	function record(
		source: OsSlideSheetSource,
		proof: string,
		result: SheetRead,
	) {
		const area = source.kind === "table" ? ` · ${source.range}` : "";
		const label =
			result.status === "ready"
				? `${result.label}${area}`
				: {
						missing:
							"Source chart, range or Sheet is no longer available. Showing last values.",
						unavailable:
							"Source Sheet is missing or you don’t have access. Showing last values.",
						error: "Could not check the source Sheet. Showing last values.",
					}[result.status];
		known.set(sourceKey(source, proof), {
			label,
			at: result.status === "ready" ? Date.now() : undefined,
		});
	}

	function render() {
		const slide = ctx.active();
		if (pending && pending.slideId !== slide?.id) dismiss();
		const links =
			slide?.elements.filter(({ props }) => props?.sheetSource) ?? [];
		const selected = ctx.selected();
		const visible = selected?.props?.sheetSource ? [selected] : links;
		const reads = visible.map(({ props }) =>
			known.get(sourceKey(props!.sheetSource!, props!.sheetLinkProof!)),
		);
		const labels = reads.map((read) => read?.label ?? "Checking source Sheet…");
		// Values follow the Sheet on open and on Refresh links only, so say of when.
		const oldest = Math.min(...reads.map((read) => read?.at ?? Infinity));
		if (Number.isFinite(oldest))
			labels.push(
				`Read at ${bridge.format.date(oldest, { timeStyle: "short" })}`,
			);
		const text = [...new Set(labels)].join(" • ");
		if (details.textContent !== text) details.textContent = text;
		panel.hidden = links.length === 0;
		refreshButton.hidden = !canLink;
		refreshButton.disabled = refreshing;
	}

	async function refresh(slideId?: string) {
		const points = (state.deck?.slides ?? [])
			.filter((slide) => !slideId || slide.id === slideId)
			.flatMap((slide) =>
				slide.elements.flatMap((element) => {
					const { sheetSource: source, sheetLinkProof: proof } =
						element.props ?? {};
					return source && proof
						? [
								{
									slideId: slide.id,
									element,
									source,
									proof,
									key: sourceKey(source, proof),
								},
							]
						: [];
				}),
			);
		const sources = new Map(points.map((point) => [point.key, point]));
		const results = new Map<string, SheetRead>();
		const entries = [...sources.entries()];
		for (let index = 0; index < entries.length; index += 4) {
			await Promise.all(
				entries
					.slice(index, index + 4)
					.map(async ([key, { source, proof }]) => {
						const result = await read(source, proof);
						results.set(key, result);
						record(source, proof, result);
					}),
			);
			if (state.destroyed || !state.available) return;
		}
		const bySlide = new Map<
			string,
			Map<OsPresentationElement, OsSlideSheetValues>
		>();
		for (const point of points) {
			const result = results.get(point.key);
			if (result?.status !== "ready") continue;
			const values = result.values;
			const original =
				values.kind === "chart"
					? point.element.props?.chart
					: point.element.props?.rows;
			if (
				JSON.stringify(original) ===
				JSON.stringify(values.kind === "chart" ? values.chart : values.rows)
			)
				continue;
			const updates = bySlide.get(point.slideId) ?? new Map();
			updates.set(point.element, values);
			bySlide.set(point.slideId, updates);
		}
		if (!state.deck || state.pointer || state.exporting || !bySlide.size) {
			render();
			return;
		}
		let applied = false;
		const slides = state.deck.slides.map((slide) => {
			const updates = bySlide.get(slide.id);
			if (!updates) return slide;
			const elements = slide.elements.map((element) => {
				const values = updates.get(element);
				return values ? withSlideSheetValues(element, values) : element;
			});
			if (
				elements.every((element, index) => element === slide.elements[index]) ||
				presentationSlideTextLength({ elements }) > OS_SLIDE_MAX_TEXT_CHARS
			)
				return slide;
			applied = true;
			return { ...slide, elements };
		});
		if (!applied) {
			render();
			return;
		}
		if (slideId && ctx.canWrite()) ctx.remember();
		state.deck = { ...state.deck, slides };
		if (ctx.editable) ctx.changed();
		ctx.render();
	}

	async function refreshLinks(slideId?: string) {
		if (refreshing) return;
		refreshing = true;
		render();
		try {
			await refresh(slideId);
		} finally {
			refreshing = false;
			if (!state.destroyed) render();
		}
	}
	refreshButton.onclick = () => void refreshLinks(ctx.active()?.id);

	function dismiss(focus = false) {
		pending = undefined;
		paste.hidden = true;
		if (focus) stage.focus({ preventScroll: true });
	}

	function place(data: SheetClipboard, proof?: string) {
		const slide = ctx.active();
		if (!slide || !ctx.editable || state.destroyed || !state.available) return;
		const { values } = data;
		const element: OsPresentationElement =
			values.kind === "table"
				? sheetTableElement(ctx, slide, values.rows)
				: ctx.placeFreely({
						...newSlideElement("chart", ctx.sameType(slide, "chart")),
						x: 120,
						y: 135,
						width: 960,
						height: 450,
						props: { chart: values.chart },
					});
		if (proof)
			element.props = {
				...element.props,
				sheetSource: data.source,
				sheetLinkProof: proof,
			};
		if (
			slide.elements.length >= OS_SLIDE_MAX_ELEMENTS ||
			presentationSlideTextLength({ elements: [...slide.elements, element] }) >
				OS_SLIDE_MAX_TEXT_CHARS
		) {
			ctx.message("This slide has no room for the pasted data.", true, 5000);
			dismiss(true);
			return;
		}
		dismiss();
		ctx.setMode(true);
		ctx.commitText();
		ctx.addElement(element);
		stage.focus({ preventScroll: true });
	}

	async function choose(mode: PasteMode) {
		const data = pending;
		if (!data || data.slideId !== ctx.active()?.id) return;
		let proof: string | undefined;
		if (mode === "linked") {
			link.disabled = true;
			try {
				const result = await read(data.source);
				if (pending !== data || state.destroyed) return;
				if (result.status !== "ready" || !result.proof) {
					ctx.message(
						"This Sheet selection cannot be linked. Paste it just this once to keep the copied values.",
						true,
						6000,
					);
					once.focus();
					return;
				}
				proof = result.proof;
				record(data.source, proof, result);
			} finally {
				link.disabled = false;
			}
		}
		chosePreference = true;
		preference = mode;
		void bridge
			.call("slides.sheetChart.pastePreference", mode)
			.catch(() => undefined);
		place(data, proof);
	}
	link.onclick = () => choose("linked");
	once.onclick = () => choose("once");
	ctx.button("cancel-sheet-paste").onclick = () => dismiss(true);
	paste.onkeydown = (event) => {
		event.stopPropagation();
		if (event.key === "Escape") dismiss(true);
	};

	const onPaste = (event: ClipboardEvent) => {
		if (
			event.defaultPrevented ||
			!ctx.editable ||
			!state.available ||
			state.loading ||
			!ctx.presenter.hidden ||
			!event.clipboardData ||
			(event.target as HTMLElement).closest(
				"input,textarea,select,[contenteditable],dialog",
			)
		)
			return;
		const slide = ctx.active();
		if (!slide) return;
		const data = clipboardPayload.safeParse(
			readSheetClipboard(event.clipboardData),
		).data;
		if (!data) return;
		event.preventDefault();
		event.stopImmediatePropagation();
		if (!canLink) {
			place(data);
			return;
		}
		pending = { ...data, slideId: slide.id };
		paintPreference();
		paste.hidden = false;
		(preference === "linked" ? link : once).focus();
	};
	root.addEventListener("paste", onPaste, true);
	return {
		refresh: refreshLinks,
		render,
		dispose: () => root.removeEventListener("paste", onPaste, true),
	};
}
