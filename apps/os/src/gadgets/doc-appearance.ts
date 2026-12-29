import type { DocumentContent } from "./doc-client-types";
import type { DocPopovers } from "./doc-popovers";

export const sameAppearance = (a?: DocumentContent, b?: DocumentContent) =>
	(a?.appearance?.typeface ?? "sans") === (b?.appearance?.typeface ?? "sans") &&
	(a?.appearance?.wide ?? false) === (b?.appearance?.wide ?? false) &&
	JSON.stringify(a?.appearance?.footer ?? null) ===
		JSON.stringify(b?.appearance?.footer ?? null);

export function mountDocAppearance(options: {
	toolbar: HTMLElement;
	page: HTMLElement;
	appearanceMenu: HTMLElement;
	popovers: DocPopovers;
	editable: boolean;
	draft: DocumentContent | undefined;
	setDraft: (draft: DocumentContent) => void;
	changed: () => void;
	focusEditorOnClose: (restoreFocus: boolean) => void;
}) {
	const {
		toolbar,
		page,
		appearanceMenu,
		editable,
		setDraft,
		changed,
		focusEditorOnClose,
	} = options;
	const { showPop, closePop, isPopOpen } = options.popovers;
	const appearance = () => ({
		typeface: options.draft?.appearance?.typeface ?? ("sans" as const),
		wide: options.draft?.appearance?.wide ?? false,
	});
	function showAppearance() {
		const value = appearance();
		page.dataset.typeface = value.typeface;
		page.dataset.wide = String(value.wide);
		for (const node of appearanceMenu.querySelectorAll<HTMLButtonElement>(
			"[data-typeface]",
		))
			node.setAttribute(
				"aria-pressed",
				String(node.dataset.typeface === value.typeface),
			);
		appearanceMenu
			.querySelector<HTMLButtonElement>(".doc-wide")
			?.setAttribute("aria-pressed", String(value.wide));
	}

	const appearanceButton = document.createElement("button");
	appearanceButton.type = "button";
	appearanceButton.className = "doc-appearance-button";
	appearanceButton.textContent = "Aa";
	appearanceButton.title = "Typeface & width";
	appearanceButton.setAttribute("aria-label", "Typeface & width");
	appearanceButton.setAttribute("aria-haspopup", "dialog");
	appearanceButton.onmousedown = (event) => event.preventDefault();
	appearanceButton.onclick = () => {
		if (isPopOpen(appearanceMenu)) return closePop(appearanceMenu);
		showAppearance();
		const box = appearanceButton.getBoundingClientRect();
		showPop(
			{
				pop: appearanceMenu,
				owner: appearanceButton,
				kind: "dialog",
				onClose: focusEditorOnClose,
			},
			{ left: box.right - 250, top: box.bottom + 4 },
		);
	};
	const pinned = toolbar.querySelector(".doc-pinned");
	// A phone has no room to keep it in view; there it scrolls with the rest.
	if (pinned && innerWidth >= 480) pinned.lastChild!.before(appearanceButton);
	else toolbar.insertBefore(appearanceButton, pinned);
	const appearanceGrid = document.createElement("div");
	appearanceGrid.className = "doc-appearance-grid";
	const setAppearance = (
		typeface: "sans" | "serif" | "mono",
		wide: boolean,
	) => {
		const draft = options.draft;
		if (!draft || !editable) return;
		const { appearance: old, ...rest } = draft;
		// The page footer has no control here; a typeface change must keep it.
		const footer = old?.footer ? { footer: old.footer } : {};
		setDraft(
			typeface === "sans" && !wide && !old?.footer
				? rest
				: { ...rest, appearance: { typeface, wide, ...footer } },
		);
		showAppearance();
		changed();
	};
	for (const [typeface, label, sample] of [
		["sans", "Default", "Sans"],
		["serif", "Serif", "Aa"],
		["mono", "Mono", "Aa"],
	] as const) {
		const tile = document.createElement("button");
		tile.type = "button";
		tile.dataset.typeface = typeface;
		tile.disabled = !editable;
		tile.innerHTML = "<span></span><small></small>";
		tile.children[0]!.textContent = label;
		tile.children[1]!.textContent = sample;
		tile.onclick = () => setAppearance(typeface, appearance().wide);
		appearanceGrid.append(tile);
	}
	const wideButton = document.createElement("button");
	wideButton.type = "button";
	wideButton.className = "doc-wide";
	wideButton.disabled = !editable;
	wideButton.innerHTML = "<span>Full width</span><i aria-hidden=true></i>";
	wideButton.onclick = () => {
		const value = appearance();
		setAppearance(value.typeface, !value.wide);
	};
	appearanceMenu.append(appearanceGrid, wideButton);

	return { showAppearance };
}
