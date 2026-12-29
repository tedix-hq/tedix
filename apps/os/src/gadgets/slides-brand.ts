import type {
	OsPresentationCanvasSlide,
	OsPresentationDeck,
	OsPresentationLayout,
} from "@tedix/api-contract/schemas/os-output-presentation";
import { NEW_SLIDE_LAYOUTS, newCanvasSlide } from "./slides-engine";

export const LAYOUT_GEOMETRY = ["x", "y", "width", "height"] as const;

let builtInLayouts: OsPresentationLayout[] | undefined;

export function slideLayouts(
	deck?: OsPresentationDeck,
): OsPresentationLayout[] {
	return (
		deck?.layouts ??
		(builtInLayouts ??= NEW_SLIDE_LAYOUTS.map(([id, name]) => ({
			id,
			name,
			placeholders: newCanvasSlide(id).elements.map(
				({ placeholderId, ...element }) => ({
					...element,
					id: placeholderId!,
					type: element.type as OsPresentationLayout["placeholders"][number]["type"],
				}),
			),
		})))
	);
}

export function slideFromLayout(
	deck: OsPresentationDeck,
	id?: string,
): OsPresentationCanvasSlide {
	const layouts = slideLayouts(deck);
	const layout = id ? layouts.find((row) => row.id === id) : layouts[0];
	const slide = newCanvasSlide(
		layout?.id === "title" ? "title" : "title-content",
	);
	return {
		...slide,
		layout:
			NEW_SLIDE_LAYOUTS.find(([key]) => key === layout?.id)?.[0] ?? "blank",
		layoutId: layout?.id,
		background: deck.theme?.background ?? "#ffffff",
		elements:
			layout?.placeholders.map(({ id, ...element }) => ({
				...element,
				id: `${element.type}-${crypto.randomUUID()}`,
				placeholderId: id,
			})) ?? [],
	};
}

export function applySlideLayout(
	slide: OsPresentationCanvasSlide,
	layout: OsPresentationLayout,
): OsPresentationCanvasSlide {
	const remaining = [...layout.placeholders];
	const elements = slide.elements.map((element) => {
		const exact = remaining.findIndex(
			(slot) => slot.id === element.placeholderId && slot.type === element.type,
		);
		const index =
			exact >= 0
				? exact
				: remaining.findIndex(
						(slot) =>
							slot.type === element.type ||
							(slot.type === "text" && element.type === "bullet"),
					);
		if (index < 0)
			return {
				...element,
				placeholderId: undefined,
				layoutOverrides: undefined,
			};
		const [slot] = remaining.splice(index, 1);
		const { id, x, y, width, height } = slot!;
		return {
			...element,
			placeholderId: id,
			layoutOverrides: undefined,
			x,
			y,
			width,
			height,
		};
	});
	return {
		...slide,
		layoutId: layout.id,
		layout: NEW_SLIDE_LAYOUTS.find(([id]) => id === layout.id)?.[0] ?? "blank",
		elements,
	};
}

/** Materialize changes together with their layout so older viewers keep the same canvas. */
export function updateSlideBrand(
	deck: OsPresentationDeck,
	brand: Pick<OsPresentationDeck, "theme" | "logo" | "layouts">,
): OsPresentationDeck {
	const before = slideLayouts(deck);
	const after = brand.layouts ?? before;
	return {
		...deck,
		...brand,
		slides: deck.slides.map((slide) => {
			const previous = before.find(
				(row) => row.id === (slide.layoutId ?? slide.layout),
			);
			const current = after.find((row) => row.id === previous?.id);
			const background =
				slide.backgroundOverride ||
				(slide.backgroundOverride === undefined &&
					slide.background !== (deck.theme?.background ?? "#ffffff"))
					? slide.background
					: (brand.theme?.background ?? "#ffffff");
			if (!previous)
				return background === slide.background
					? slide
					: { ...slide, background };
			const used = new Set(
				slide.elements.flatMap(({ placeholderId }) =>
					placeholderId ? [placeholderId] : [],
				),
			);
			const elements = slide.elements.map((element) => {
				// Older slides have no slot IDs. Match the closest unused box of the
				// same type, without adopting arbitrary added elements.
				const legacy =
					!deck.layouts && !slide.layoutId && !element.placeholderId
						? previous.placeholders
								.filter((row) => row.type === element.type && !used.has(row.id))
								.map((row) => ({
									row,
									matches: LAYOUT_GEOMETRY.filter(
										(key) => row[key] === element[key],
									).length,
								}))
								.filter(({ matches }) => matches >= 2)
								.sort((a, b) => b.matches - a.matches)[0]?.row
						: undefined;
				const old = element.placeholderId
					? previous.placeholders.find(
							(row) => row.id === element.placeholderId,
						)
					: legacy;
				if (!old) return element;
				used.add(old.id);
				const next = current?.placeholders.find((row) => row.id === old.id);
				if (!next) {
					const {
						placeholderId: _,
						layoutOverrides: _overrides,
						...detached
					} = element;
					return detached;
				}
				const overrides = LAYOUT_GEOMETRY.filter(
					(key) =>
						element.layoutOverrides?.includes(key) || element[key] !== old[key],
				);
				const inherited = {
					...element,
					placeholderId: next.id,
					layoutOverrides: overrides.length ? overrides : undefined,
				};
				for (const key of LAYOUT_GEOMETRY)
					if (!overrides.includes(key)) inherited[key] = next[key];
				return inherited;
			});
			return {
				...slide,
				background,
				elements,
				layoutId: current?.id,
				layout: current ? slide.layout : "blank",
			};
		}),
	};
}
