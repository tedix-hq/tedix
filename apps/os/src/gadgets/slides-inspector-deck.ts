import type {
	OsPresentationCanvasSlide,
	OsPresentationLogo,
} from "@tedix/api-contract/schemas/os-output-presentation";
import { slideNameFollowsTitle } from "@tedix/api-contract/utils/presentation-label";
import type { SlidesContext } from "./slides-context";
import type { InspectorFields } from "./slides-inspector-fields";

/** What `chooseImage` targets to set the deck logo rather than an element. */
export const DECK_LOGO = "deck-logo";

export function buildDeckFields(
	{
		active,
		canWrite,
		chooseImage,
		mutate,
		state,
		stored,
		updateSlide,
	}: SlidesContext,
	{ field, colorField }: InspectorFields,
	basics: HTMLElement,
	extras: HTMLElement,
) {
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
		() => slide((row) => (slideNameFollowsTitle(row) ? "" : row.name)),
		(value) => {
			const name = value.trim().slice(0, 200);
			edit((row) => ({
				...row,
				name: name || "Untitled slide",
				nameMode: name ? "custom" : "title",
			}));
		},
		{ wide: true },
	).setAttribute("placeholder", "Use slide title");
	colorField(
		basics,
		"Background",
		() => slide((row) => row.background),
		(value) =>
			edit(
				(row) => ({
					...row,
					background: value || state.deck?.theme?.background || "#ffffff",
					backgroundOverride: !!value,
				}),
				"background",
			),
		{ label: "Use deck background", value: "" },
	);
	field(
		extras,
		"Background style",
		() => slide((row) => row.background),
		(value) =>
			edit((row) => ({ ...row, background: value, backgroundOverride: true })),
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
	logo.textContent = state.deck?.logo ? "Replace deck logo" : "Add deck logo";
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
}
