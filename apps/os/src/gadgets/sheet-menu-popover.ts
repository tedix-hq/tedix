import type { MenusContext } from "./sheet-menu-context";

export interface MenuAction {
	label: string;
	action: string;
	run: () => void;
	disabled?: boolean;
	danger?: boolean;
}

export type MenuItem = "-" | MenuAction | { heading: string };

export function createSheetMenuPopover({
	state,
	root,
	grid,
	table,
}: Pick<MenusContext, "state" | "root" | "grid" | "table">) {
	let reopenGuard: { anchor: Element; until: number } | undefined;
	function popover(
		at: HTMLElement | { x: number; y: number },
		label: string,
		role: string,
		fill: (panel: HTMLElement, close: () => void) => (() => void) | void,
		{ form = false } = {},
	) {
		state.closeMenu?.();
		const anchor = at instanceof HTMLElement ? at : undefined;
		// A second press on the button that opened a menu only closes it.
		if (
			anchor &&
			reopenGuard?.anchor === anchor &&
			Date.now() < reopenGuard.until
		)
			return;
		// A menu opened on a cell or heading closes when the grid scrolls away from
		// it. A toolbar menu stays put, so a grid still coasting from a flick must
		// not close it; only a new touch on the grid does.
		const leave = anchor && !grid.contains(anchor) ? "touchstart" : "scroll";
		const panel = document.createElement("div");
		panel.className = "menu";
		panel.setAttribute("role", role);
		panel.setAttribute("aria-label", label);
		const close = () => {
			cleanUp?.();
			panel.remove();
			document.removeEventListener("mousedown", outside, true);
			window.removeEventListener("blur", close);
			grid.removeEventListener(leave, close);
			anchor?.setAttribute("aria-expanded", "false");
			state.closeMenu = undefined;
		};
		const outside = (event: Event) => {
			if (panel.contains(event.target as Node)) return;
			if (anchor?.contains(event.target as Node))
				reopenGuard = { anchor, until: Date.now() + 400 };
			close();
		};
		const cleanUp = fill(panel, close);
		panel.addEventListener("keydown", (event) => {
			if (event.key === "Escape" || (!form && event.key === "Tab")) {
				event.preventDefault();
				event.stopPropagation();
				close();
				(anchor ?? table).focus({ preventScroll: true });
			} else if (
				!form &&
				(event.key === "ArrowDown" || event.key === "ArrowUp")
			) {
				event.preventDefault();
				event.stopPropagation();
				const items = [
					...panel.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
				];
				const index = items.indexOf(
					document.activeElement as HTMLButtonElement,
				);
				items[
					(index + (event.key === "ArrowDown" ? 1 : -1) + items.length) %
						items.length
				]?.focus();
			}
		});
		root.append(panel);
		const box = anchor?.getBoundingClientRect(),
			x = box ? box.left : (at as { x: number }).x,
			y = box ? box.bottom + 4 : (at as { y: number }).y;
		panel.style.left =
			Math.max(8, Math.min(x, window.innerWidth - panel.offsetWidth - 8)) +
			"px";
		panel.style.top =
			Math.max(8, Math.min(y, window.innerHeight - panel.offsetHeight - 8)) +
			"px";
		anchor?.setAttribute("aria-expanded", "true");
		document.addEventListener("mousedown", outside, true);
		if (!form) window.addEventListener("blur", close);
		grid.addEventListener(leave, close, { passive: true });
		state.closeMenu = close;
		panel.tabIndex = -1;
		const firstButton = form
			? null
			: panel.querySelector<HTMLElement>("button:not(:disabled)");
		(firstButton ?? panel).focus({ preventScroll: true });
	}
	function openMenu(
		at: HTMLElement | { x: number; y: number },
		label: string,
		items: MenuItem[],
		{ groupJumpLabel }: { groupJumpLabel?: string } = {},
	) {
		popover(at, label, "menu", (panel, close) => {
			const commands = groupJumpLabel ? document.createElement("div") : panel;
			const jumps = groupJumpLabel ? document.createElement("div") : null;
			if (jumps && groupJumpLabel) {
				panel.classList.add("menu-with-jumps");
				commands.className = "menu-commands";
				jumps.className = "menu-jumps";
				jumps.setAttribute("role", "group");
				jumps.setAttribute("aria-label", groupJumpLabel);
				// Keep the first command as the initial keyboard focus.
				panel.append(commands, jumps);
			}
			let group = commands;
			for (const item of items) {
				if (item === "-") {
					if (group.lastElementChild?.tagName === "BUTTON")
						group.append(document.createElement("hr"));
					continue;
				}
				if ("heading" in item) {
					group = document.createElement("div");
					group.setAttribute("role", "group");
					group.setAttribute("aria-label", item.heading);
					const heading = document.createElement("div");
					heading.className = "menu-heading";
					heading.setAttribute("aria-hidden", "true");
					heading.textContent = item.heading;
					group.append(heading);
					commands.append(group);
					if (jumps) {
						const destination = group;
						const jump = document.createElement("button");
						jump.type = "button";
						jump.setAttribute("role", "menuitem");
						jump.textContent = item.heading;
						jump.onclick = () => {
							destination
								.querySelector<HTMLElement>("button:not(:disabled)")
								?.focus({ preventScroll: true });
							commands.scrollTop = destination.offsetTop;
						};
						jumps.append(jump);
					}
					continue;
				}
				const button = document.createElement("button");
				button.type = "button";
				button.textContent = item.label;
				button.dataset.action = item.action;
				button.disabled = !!item.disabled;
				button.setAttribute("role", "menuitem");
				if (item.danger) button.className = "danger";
				button.onclick = () => {
					close();
					table.focus({ preventScroll: true });
					item.run();
				};
				group.append(button);
			}
		});
	}

	return { popover, openMenu };
}
