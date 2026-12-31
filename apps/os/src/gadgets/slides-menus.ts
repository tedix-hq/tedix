import type { OsPresentationCanvasSlide } from "@tedix/api-contract/schemas/os-output-presentation";
import type { SlidesContext } from "./slides-context";
import { slideLayouts } from "./slides-brand";

/**
 * The bar's drop-down menus (one open at a time), the go-to-slide list, the
 * slide-list toggle and the keyboard shortcuts dialog.
 */
export function createSlidesMenus(
	ctx: SlidesContext,
	selectedSlides: () => OsPresentationCanvasSlide[],
) {
	const { state, main, button, find, active } = ctx;
	const gotoMenu = find("#goto-menu");
	const shortcuts = find("#shortcuts");
	const menus: Array<(focus?: boolean) => void> = [];
	let shortcutsFrom: HTMLElement | null = null;

	/** On a narrow screen a menu slides left or right until all of it shows. */
	function keepInView(list: HTMLElement) {
		// Measured from its button: the list itself is still growing into place.
		const anchor = list.parentElement!.getBoundingClientRect();
		const width = list.offsetWidth;
		const left = list.classList.contains("end")
			? anchor.right - width
			: anchor.left;
		const fits = Math.max(8, Math.min(left, window.innerWidth - width - 8));
		list.style.translate = fits === left ? "" : `${fits - left}px`;
	}
	function menu(trigger: HTMLButtonElement, list: HTMLElement) {
		const close = (focus = false) => {
			if (list.hidden) return;
			// Hand focus back only if it would otherwise be lost with the list.
			const inside = list.contains(document.activeElement);
			list.hidden = true;
			trigger.setAttribute("aria-expanded", "false");
			if (focus && inside) trigger.focus();
		};
		const items = () =>
			Array.from(
				list.querySelectorAll<HTMLButtonElement>("[role=menuitem]"),
			).filter((item) => !item.disabled && !item.hidden);
		const search = list.querySelector<HTMLInputElement>(".slides-menu-search");
		const filter = () => {
			if (!search) return;
			const query = search.value.trim().toLowerCase();
			for (const item of list.querySelectorAll<HTMLButtonElement>(
				"[role=menuitem]",
			))
				item.hidden =
					item.hasAttribute("data-unavailable") ||
					(!!query && !item.textContent!.toLowerCase().includes(query));
			for (const rule of list.querySelectorAll("hr")) rule.hidden = !!query;
		};
		if (search) search.oninput = filter;
		const open = () => {
			for (const other of menus) other();
			if (search) {
				search.value = "";
				filter();
			}
			list.hidden = false;
			keepInView(list);
			trigger.setAttribute("aria-expanded", "true");
			(search ?? items()[0])?.focus();
		};
		trigger.onclick = () => {
			if (!list.hidden) return close();
			open();
		};
		list.onkeydown = (event) => {
			const all = items(),
				at = all.indexOf(document.activeElement as HTMLButtonElement);
			const typing = event.target === search;
			if (typing && event.key === "Enter") all[0]?.click();
			else if (typing && (event.key === "Home" || event.key === "End")) return;
			else if (event.key === "Escape") close(true);
			else if (event.key === "ArrowDown") all[(at + 1) % all.length]?.focus();
			else if (event.key === "ArrowUp")
				all[(at - 1 + all.length) % all.length]?.focus();
			else if (event.key === "Home") all[0]?.focus();
			else if (event.key === "End") all.at(-1)?.focus();
			else if (event.key === "Tab") return close();
			else return;
			event.preventDefault();
			event.stopPropagation();
		};
		list.addEventListener("click", (event) => {
			if ((event.target as HTMLElement).closest("[role=menuitem]")) close(true);
		});
		menus.push(close);
		return open;
	}
	const openInsert = menu(button("insert"), find("#insert-menu"));
	menu(button("more"), find("#more-menu"));
	menu(button("align"), find("#align-menu"));
	const slideMenu = find("#slide-menu");
	const slideMenuToggle = button("slide-menu-toggle");
	const skipSlide = button("skip-slide");
	const showSlide = button("show-slide");
	const earlier = button("move-slide-earlier");
	const later = button("move-slide-later");
	menu(slideMenuToggle, slideMenu);
	const toggleSlideMenu = slideMenuToggle.onclick!;
	slideMenuToggle.onclick = (event) => {
		const selected = selectedSlides();
		skipSlide.hidden = !selected.some((slide) => !slide.skipped);
		showSlide.hidden = !selected.some((slide) => slide.skipped);
		const slides = state.deck?.slides ?? [];
		earlier.disabled = selected.includes(slides[0]!);
		later.disabled = selected.includes(slides.at(-1)!);
		toggleSlideMenu.call(slideMenuToggle, event);
	};
	function setSkipped(skipped: boolean) {
		ctx.commitText();
		ctx.commitNotes();
		const ids = new Set(
			selectedSlides()
				.filter((slide) => !!slide.skipped !== skipped)
				.map((slide) => slide.id),
		);
		if (!ids.size) return;
		ctx.mutate(() => {
			const deck = state.deck!;
			state.deck = {
				...deck,
				slides: deck.slides.map((slide) => {
					if (!ids.has(slide.id)) return slide;
					const next = { ...slide };
					if (skipped) next.skipped = true;
					else delete next.skipped;
					return next;
				}),
			};
		});
	}
	const move = (by: 1 | -1) =>
		ctx.moveSlides(new Set(selectedSlides().map((slide) => slide.id)), by);
	earlier.onclick = () => move(-1);
	later.onclick = () => move(1);
	skipSlide.onclick = () => setSkipped(true);
	showSlide.onclick = () => setSkipped(false);
	const layoutMenu = find("#layout-menu");
	const openLayouts = menu(button("layouts"), layoutMenu);
	button("layouts").onclick = () => {
		if (!layoutMenu.hidden) {
			layoutMenu.hidden = true;
			button("layouts").setAttribute("aria-expanded", "false");
			return;
		}
		layoutMenu.replaceChildren(
			...slideLayouts(state.deck).map(({ id, name }) => {
				const item = document.createElement("button");
				item.setAttribute("role", "menuitem");
				item.dataset.layout = id;
				item.textContent = name;
				item.onclick = () => ctx.addSlide(id);
				return item;
			}),
		);
		openLayouts();
	};
	// Go to slide: the counter opens a list of every slide by number and title.
	menu(button("slide-count"), gotoMenu);
	const openGoto = button("slide-count").onclick!;
	button("slide-count").onclick = (event) => {
		if (gotoMenu.hidden)
			gotoMenu.replaceChildren(
				...(state.deck?.slides ?? []).map((slide, index) => {
					const item = document.createElement("button");
					item.setAttribute("role", "menuitem");
					item.textContent = `${index + 1}. ${ctx.thumbCaption(slide.id) || slide.name}`;
					if (slide === active()) item.setAttribute("aria-current", "true");
					item.onclick = () => ctx.selectSlide(index);
					return item;
				}),
			);
		openGoto.call(button("slide-count"), event);
	};

	function toggleRail() {
		const hide = main.dataset.rail !== "hidden";
		if (hide) main.dataset.rail = "hidden";
		else delete main.dataset.rail;
		button("toggle-rail").textContent = hide
			? "Show slide list"
			: "Hide slide list";
		ctx.fit();
	}
	button("toggle-rail").onclick = toggleRail;
	// On a phone the slide itself gets the room; the count and arrows move on.
	if (window.matchMedia?.("(max-width:480px)").matches) toggleRail();
	function showShortcuts(show: boolean) {
		if (show === !shortcuts.hidden) return;
		shortcuts.hidden = !show;
		if (show) {
			shortcutsFrom = document.activeElement as HTMLElement | null;
			shortcuts.focus();
		} else shortcutsFrom?.focus?.();
	}
	button("show-shortcuts").onclick = () => showShortcuts(true);
	button("close-shortcuts").onclick = () => showShortcuts(false);
	shortcuts.onclick = (event) => {
		if (event.target === shortcuts) showShortcuts(false);
	};

	const onOutside = (event: Event) => {
		if (!(event.target as HTMLElement).closest?.(".slides-menu-anchor"))
			for (const close of menus) close();
	};
	document.addEventListener("pointerdown", onOutside);

	return {
		openInsert,
		showShortcuts,
		toggleRail,
		dispose() {
			document.removeEventListener("pointerdown", onOutside);
		},
	};
}
