import { z } from "zod";
import { OsOutputContentSchema } from "@tedix/api-contract/schemas/os-output-content";
import {
	OsPresentationPatchOpSchema,
	OsPresentationSlideOutlineSchema,
	type OsPresentationLayoutWarningSchema,
	type OsPresentationLookSummarySchema,
	type OsPresentationCanvasSlide,
	type OsPresentationDeck,
	type OsPresentationElement,
	type OsPresentationSlide,
} from "@tedix/api-contract/schemas/os-output-presentation";
import type { PresentationContent } from "@tedix/api-contract/schemas/os-output-content";
import { slideNameFollowsTitle } from "./presentation-label";
import { slideTextWithoutLinks } from "./presentation-links";
import {
	slideBrandElements,
	slideBulletLine,
	slideShapePoint,
} from "./presentation-style";

type Outline = z.infer<typeof OsPresentationSlideOutlineSchema>;
type Look = Pick<OsPresentationDeck, "theme" | "logo" | "layouts">;
type LayoutWarning = z.infer<typeof OsPresentationLayoutWarningSchema>;
type LookSummary = z.infer<typeof OsPresentationLookSummarySchema>;

/** "Save brand to workspace" stores the brand in an otherwise empty deck. */
export function savedPresentationLook(content: unknown): Look | undefined {
	const parsed = OsOutputContentSchema.safeParse(content);
	if (!parsed.success || parsed.data.kind !== "presentation") return;
	const { deck } = parsed.data;
	if (!deck || deck.slides.length || parsed.data.slides.length) return;
	const { theme, logo, layouts } = deck;
	if (logo || layouts?.length || (theme && Object.keys(theme).length))
		return { theme, logo, layouts };
}

export function describePresentationLook(
	{ id, title }: { id: string; title: string },
	content: unknown,
): LookSummary[] {
	const look = savedPresentationLook(content);
	return look
		? [
				{
					id,
					title,
					layouts: (look.layouts ?? []).map(({ id, name, placeholders }) => ({
						id,
						name,
						placeholders: placeholders.map(
							({ id, type, text, width, height }) => ({
								id,
								type,
								prompt: text?.slice(0, 180),
								width,
								height,
							}),
						),
					})),
				},
			]
		: [];
}

function canvasSlide(
	outline: Outline,
	background = "#ffffff",
): OsPresentationCanvasSlide {
	const elements: OsPresentationElement[] = [
		{
			id: `title-${crypto.randomUUID()}`,
			type: "title",
			x: 72,
			y: 72,
			width: 1_056,
			height: 96,
			text: outline.title,
			style: { fontSize: 44, fontWeight: "semibold" },
		},
	];
	if (outline.bullets.length)
		elements.push({
			id: `bullet-${crypto.randomUUID()}`,
			type: "bullet",
			x: 72,
			y: 200,
			width: 1_056,
			height: 380,
			text: outline.bullets.join("\n"),
			style: { fontSize: 24 },
		});
	return {
		id: `slide-${crypto.randomUUID()}`,
		name: outline.title.slice(0, 200),
		nameMode: "title",
		layout: outline.bullets.length ? "title-content" : "title",
		background,
		elements,
		...outline.canvas,
		...(outline.notes ? { notes: outline.notes } : {}),
		...(outline.skipped ? { skipped: true } : {}),
	};
}

function fillLayout(
	deck: OsPresentationDeck,
	outline: Outline,
	existing?: OsPresentationCanvasSlide,
): OsPresentationCanvasSlide {
	const layoutId = outline.layoutId ?? existing?.layoutId;
	const layout = deck.layouts?.find(({ id }) => id === layoutId);
	if (!layout)
		throw new Error(
			`Unknown slide layout ${layoutId ?? "(missing)"}; choose a layout ID from the saved look or deck`,
		);
	const values = new Map(
		outline.placeholderText?.map(({ id, text }) => [id, text]),
	);
	if (values.size !== (outline.placeholderText?.length ?? 0))
		throw new Error("Use each placeholder ID only once per slide");
	for (const id of values.keys())
		if (!layout.placeholders.some((slot) => slot.id === id))
			throw new Error(`Unknown placeholder ${id} in layout ${layout.id}`);
	const title = layout.placeholders.find((slot) => slot.type === "title");
	const body =
		layout.placeholders.find((slot) => slot.type === "bullet") ??
		layout.placeholders.find((slot) => slot.type === "text");
	if (title && !values.has(title.id)) values.set(title.id, outline.title);
	if (outline.bullets.length) {
		if (!body || values.has(body.id))
			throw new Error(
				`Use either bullets or placeholderText for the body of layout ${layout.id}`,
			);
		values.set(body.id, outline.bullets.join("\n"));
	}
	const previous = existing?.layoutId === layout.id ? existing.elements : [];
	const slots = layout.placeholders.flatMap(
		({ id, text: _prompt, ...slot }) => {
			const old = previous.find((element) => element.placeholderId === id);
			const text = values.get(id) ?? old?.text;
			return text
				? [
						{
							...(old ?? {
								...slot,
								id: `${slot.type}-${crypto.randomUUID()}`,
								placeholderId: id,
							}),
							text,
						},
					]
				: [];
		},
	);
	const {
		elements: visuals,
		layout: _legacyLayout,
		...canvas
	} = outline.canvas ?? {};
	const extras =
		visuals ??
		existing?.elements.filter((element) => !element.placeholderId) ??
		[];
	if (extras.some((element) => element.placeholderId))
		throw new Error(
			"Put placeholder content in placeholderText, not canvas.elements",
		);
	return {
		...(existing ?? {
			id: `slide-${crypto.randomUUID()}`,
			nameMode: "title",
			background: deck.theme?.background ?? "#ffffff",
		}),
		...canvas,
		name:
			existing && !slideNameFollowsTitle(existing)
				? existing.name
				: ((title && values.get(title.id)) || outline.title).slice(0, 200),
		layout: "blank",
		layoutId: layout.id,
		elements: [...slots, ...extras],
		notes: outline.notes,
	};
}

function replaceOutline(
	slide: OsPresentationCanvasSlide,
	outline: Outline,
): OsPresentationCanvasSlide {
	const ordered = [...slide.elements].sort((a, b) => a.y - b.y || a.x - b.x);
	const title = ordered.find((element) => element.type === "title");
	const bullets = ordered.filter((element) => element.type === "bullet");
	const replacements = new Map<string, string>();
	if (title) replacements.set(title.id, outline.title);
	let offset = 0;
	for (const [index, element] of bullets.entries()) {
		const length =
			index === bullets.length - 1
				? outline.bullets.length - offset
				: (element.text ?? "").split("\n").filter(Boolean).length;
		replacements.set(
			element.id,
			outline.bullets.slice(offset, offset + Math.max(0, length)).join("\n"),
		);
		offset += Math.max(0, length);
	}
	const defaults = canvasSlide(outline);
	const elements = slide.elements.map((element) =>
		replacements.has(element.id)
			? { ...element, text: replacements.get(element.id) }
			: element,
	);
	if (!title) elements.push(defaults.elements[0]!);
	if (!bullets.length && outline.bullets.length)
		elements.push(defaults.elements[1]!);
	return {
		...slide,
		...(slideNameFollowsTitle(slide)
			? { name: defaults.name, nameMode: "title" }
			: {}),
		elements,
		...outline.canvas,
		...(outline.notes ? { notes: outline.notes } : { notes: undefined }),
	};
}

export function projectPresentationDeck(
	deck: OsPresentationDeck,
): OsPresentationSlide[] {
	return deck.slides.map((slide) => {
		const ordered = [...slide.elements].sort((a, b) => a.y - b.y || a.x - b.x);
		const title = ordered.find((element) => element.type === "title")?.text;
		return {
			title: (title === undefined
				? slide.name
				: slideTextWithoutLinks(title)
			).slice(0, 300),
			bullets: ordered
				.filter((element) => element.type === "bullet")
				.flatMap((element) => (element.text ?? "").split("\n"))
				.map((text) => slideTextWithoutLinks(text).trim())
				.filter(Boolean)
				.slice(0, 30),
			...(slide.notes ? { notes: slide.notes } : {}),
			...(slide.skipped ? { skipped: true } : {}),
		};
	});
}

/** Patch the primary canvas, then derive its outline without discarding visuals. */
export function applyPresentationPatch(
	content: PresentationContent,
	operations: unknown,
	look?: Look,
): { content: PresentationContent; layoutWarnings: LayoutWarning[] } {
	const ops = z
		.array(OsPresentationPatchOpSchema)
		.min(1)
		.max(100)
		.parse(operations);
	const initial = content.deck
		? []
		: content.slides.map((slide) => canvasSlide(slide));
	const deck: OsPresentationDeck = {
		...(content.deck ?? {
			width: 1_200,
			height: 675,
			activeSlideId: initial[0]?.id ?? `slide-${crypto.randomUUID()}`,
			slides: initial,
		}),
		...look,
	};
	if (look && (content.slides.length || deck.slides.length))
		throw new Error(
			"Start with an empty deck to apply a saved look. Switch the look of an existing deck in Slides.",
		);
	const slides = [...deck.slides];
	for (const [position, op] of ops.entries()) {
		const index = op.op === "move" ? op.from : op.index;
		const limit = op.op === "insert" ? slides.length : slides.length - 1;
		if (index > limit || (op.op === "move" && op.to >= slides.length))
			throw new Error(
				`ops[${position}]: ${op.op} index ${index} is out of range (the deck holds ${slides.length} slides at that step)`,
			);
		if (op.op === "insert" || op.op === "replace") {
			const previous = op.op === "replace" ? slides[index]! : undefined;
			const useLayout =
				op.slide.layoutId ||
				op.slide.placeholderText ||
				(previous?.layoutId &&
					!op.slide.canvas?.elements &&
					deck.layouts?.some(({ id }) => id === previous.layoutId));
			if (look?.layouts?.length && !useLayout)
				throw new Error(
					`ops[${position}]: choose a layoutId from the saved look`,
				);
			const slide = useLayout
				? fillLayout(deck, op.slide, previous)
				: previous
					? replaceOutline(previous, op.slide)
					: canvasSlide(op.slide, deck.theme?.background);
			if (op.slide.skipped !== undefined) {
				if (op.slide.skipped) slide.skipped = true;
				else delete slide.skipped;
			}
			slides.splice(index, previous ? 1 : 0, slide);
		} else if (op.op === "delete") slides.splice(op.index, 1);
		else slides.splice(op.to, 0, slides.splice(op.from, 1)[0]!);
	}
	const nextDeck: OsPresentationDeck = {
		...deck,
		slides,
		activeSlideId: slides.some((slide) => slide.id === deck.activeSlideId)
			? deck.activeSlideId
			: (slides[0]?.id ?? deck.activeSlideId),
	};
	const next = OsOutputContentSchema.parse({
		kind: "presentation",
		slides: projectPresentationDeck(nextDeck),
		deck: nextDeck,
	});
	if (next.kind !== "presentation") throw new Error("Expected presentation");
	return {
		content: next,
		layoutWarnings: presentationLayoutWarnings(nextDeck),
	};
}

function wrappedLines(
	text: string,
	width: number,
	size: number,
	spacing: number,
) {
	// Average glyph advances are estimates; no browser or installed fonts are
	// required. Break at word boundaries, or inside a word too wide for the box.
	let lines = 1;
	let used = 0;
	for (const word of text.split(/(\s+)/)) {
		let advance = 0;
		for (const char of word)
			advance += Math.max(
				0,
				size *
					(/\s/.test(char)
						? 0.3
						: /[ilI.,'!]/.test(char)
							? 0.28
							: /[MW@%]/.test(char)
								? 0.9
								: char.codePointAt(0)! >= 0x2e80
									? 1
									: 0.55) +
					spacing,
			);
		if (used && used + advance > width && word.trim()) {
			lines++;
			used = 0;
		}
		const extra = Math.max(0, Math.ceil(advance / width) - 1);
		lines += extra;
		used += advance - extra * width;
	}
	return lines;
}

function textHeight(element: OsPresentationElement, width: number) {
	const bullet = element.type === "bullet";
	const compact = element.props?.compact;
	const size =
		element.style.fontSize ??
		(bullet ? (compact ? 17 : 19) : element.type === "sectionLabel" ? 10 : 24);
	const lineHeight =
		element.style.lineHeight ??
		(bullet ? (compact ? 1.45 : 1.5) : size >= 40 ? 1.1 : 1.3);
	const spacing =
		element.style.letterSpacing ?? (element.type === "sectionLabel" ? 1 : 0);
	const lines = element.text!.split("\n");
	if (!bullet)
		return lines.reduce(
			(sum, line) =>
				sum + wrappedLines(line, width, size, spacing) * size * lineHeight,
			0,
		);
	const items = lines.map(slideBulletLine).filter(({ text }) => text);
	return (
		items.reduce(
			(sum, { text, level }) =>
				sum +
				wrappedLines(
					text,
					Math.max(1, width - 18 - 24 * level),
					size,
					spacing,
				) *
					size *
					lineHeight,
			0,
		) +
		Math.max(0, items.length - 1) * (compact ? 8 : 10)
	);
}

function textBox(element: OsPresentationElement, height = element.height) {
	const { x, y, width } = element;
	const box = { ...element, height };
	if (!element.style.rotation)
		return { left: x, top: y, right: x + width, bottom: y + height };
	const points = [
		{ x, y },
		{ x: x + width, y },
		{ x, y: y + height },
		{ x: x + width, y: y + height },
	].map((point) => slideShapePoint(box, point));
	return {
		left: Math.min(...points.map((point) => point.x)),
		top: Math.min(...points.map((point) => point.y)),
		right: Math.max(...points.map((point) => point.x)),
		bottom: Math.max(...points.map((point) => point.y)),
	};
}

/** Estimated text fit and text-box collisions on the stored canvas. */
export function presentationLayoutWarnings(
	deck: OsPresentationDeck,
): LayoutWarning[] {
	const warnings: LayoutWarning[] = [];
	for (const [index, slide] of deck.slides.entries()) {
		const boxes = [
			...slide.elements,
			...slideBrandElements(deck.theme, index),
		].map((element) => {
			const text =
				Boolean(element.text?.trim()) &&
				![
					"image",
					"svg",
					"logo",
					"chart",
					"arrow",
					"table",
					"divider",
				].includes(element.type);
			const insets =
				2 * ((element.style.padding ?? 0) + (element.style.borderWidth ?? 0));
			const needed = text
				? textHeight(element, Math.max(1, element.width - insets)) + insets
				: 0;
			return {
				element,
				text,
				needed,
				box: textBox(
					element,
					text && element.props?.autoHeight ? needed : element.height,
				),
			};
		});
		for (const { element, text, needed, box } of boxes) {
			if (!text) continue;
			const warning = {
				slide: index + 1,
				elementId: element.id,
				placeholderId: element.placeholderId,
			};
			if (
				(!element.props?.autoHeight && needed > element.height + 1) ||
				box.left < -1 ||
				box.top < -1 ||
				box.right > deck.width + 1 ||
				box.bottom > deck.height + 1
			)
				warnings.push({ ...warning, kind: "text_overflow" });
			const overlap = boxes.find(
				(other) =>
					other.element !== element &&
					other.element.type !== "arrow" &&
					Math.min(box.right, other.box.right) -
						Math.max(box.left, other.box.left) >
						2 &&
					Math.min(box.bottom, other.box.bottom) -
						Math.max(box.top, other.box.top) >
						2,
			);
			if (overlap)
				warnings.push({
					...warning,
					kind: "overlap",
					overlapsWith: overlap.element.id,
				});
			if (warnings.length >= 40) return warnings.slice(0, 40);
		}
	}
	return warnings;
}
