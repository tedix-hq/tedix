import { canonicalJsonText } from "../lib/diff/canonical-json";
import type { DocumentContent } from "./doc-client-types";
import { PHONE_WIDTH } from "./doc-layout";
import type { DocPopovers } from "./doc-popovers";

export const sameDocumentSettings = (
	a?: DocumentContent,
	b?: DocumentContent,
) =>
	canonicalJsonText(a?.figureSource) === canonicalJsonText(b?.figureSource) &&
	(a?.appearance?.typeface ?? "sans") === (b?.appearance?.typeface ?? "sans") &&
	(a?.appearance?.wide ?? false) === (b?.appearance?.wide ?? false) &&
	(a?.appearance?.footer ?? "") === (b?.appearance?.footer ?? "") &&
	(a?.appearance?.pageNumbers ?? false) ===
		(b?.appearance?.pageNumbers ?? false) &&
	canonicalJsonText(a?.appearance?.look) ===
		canonicalJsonText(b?.appearance?.look);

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
	look: { show: () => void; open: () => void; canOpen: boolean };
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
		footer: options.draft?.appearance?.footer,
		pageNumbers: options.draft?.appearance?.pageNumbers,
		look: options.draft?.appearance?.look,
	});
	const numbersButton = document.createElement("button"),
		footerInput = document.createElement("input"),
		footerText = document.createTextNode("");
	function showAppearance() {
		const value = appearance();
		options.look.show();
		footerText.data = value.look?.footer
			? "Line at the top, from the second page"
			: "Page footer, from the second page";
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
		numbersButton.setAttribute("aria-pressed", String(!!value.pageNumbers));
		if (document.activeElement !== footerInput)
			footerInput.value = value.footer ?? "";
	}

	const appearanceButton = document.createElement("button");
	appearanceButton.type = "button";
	appearanceButton.className = "doc-appearance-button";
	appearanceButton.textContent = "Aa";
	appearanceButton.title = appearanceMenu.getAttribute("aria-label")!;
	appearanceButton.setAttribute("aria-label", appearanceButton.title);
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
			{ left: box.right - 280, top: box.bottom + 4 },
		);
	};
	const pinned = toolbar.querySelector(".doc-pinned");
	// A phone has no room to keep it in view; there it scrolls with the rest.
	if (pinned && innerWidth >= PHONE_WIDTH)
		pinned.lastChild!.before(appearanceButton);
	else toolbar.insertBefore(appearanceButton, pinned);
	const appearanceGrid = document.createElement("div");
	appearanceGrid.className = "doc-appearance-grid";
	const setAppearance = (change: Partial<ReturnType<typeof appearance>>) => {
		const draft = options.draft;
		if (!draft || !editable) return;
		const { appearance: _old, ...rest } = draft;
		const { typeface, wide, footer, pageNumbers, look } = {
			...appearance(),
			...change,
		};
		setDraft(
			typeface === "sans" && !wide && !footer && !pageNumbers && !look
				? rest
				: {
						...rest,
						appearance: {
							typeface,
							wide,
							...(footer ? { footer } : {}),
							...(pageNumbers ? { pageNumbers } : {}),
							...(look ? { look } : {}),
						},
					},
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
		tile.onclick = () => setAppearance({ typeface });
		appearanceGrid.append(tile);
	}
	const wideButton = document.createElement("button");
	wideButton.type = "button";
	wideButton.className = "doc-wide";
	wideButton.disabled = !editable;
	wideButton.innerHTML = "<span>Full width</span><i aria-hidden=true></i>";
	wideButton.onclick = () => setAppearance({ wide: !appearance().wide });
	numbersButton.type = "button";
	numbersButton.className = "doc-wide";
	numbersButton.disabled = !editable;
	numbersButton.innerHTML =
		"<span>Page numbers in print and PDF</span><i aria-hidden=true></i>";
	numbersButton.onclick = () =>
		setAppearance({ pageNumbers: !appearance().pageNumbers });
	const footerLabel = document.createElement("label");
	footerLabel.className = "doc-footer";
	footerLabel.append(footerText);
	footerInput.type = "text";
	footerInput.maxLength = 200;
	footerInput.disabled = !editable;
	footerInput.placeholder = "Company, address or offer number";
	footerInput.oninput = () =>
		setAppearance({ footer: footerInput.value.trim() || undefined });
	footerLabel.append(footerInput);
	appearanceMenu.append(appearanceGrid, wideButton, numbersButton, footerLabel);
	if (options.look.canOpen) {
		const lookButton = document.createElement("button");
		lookButton.type = "button";
		lookButton.className = "doc-look-open";
		lookButton.textContent = "Company look and templates…";
		lookButton.onclick = () => {
			closePop(appearanceMenu);
			options.look.open();
		};
		appearanceMenu.append(lookButton);
	}

	return { showAppearance };
}
