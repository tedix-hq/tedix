import { useEffect, useState, type ReactNode } from "react";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Kbd } from "@/components/kumo/kbd";
import { shouldIgnorePageShortcut } from "@/lib/keyboard";

/** The palette entry fires this so the open list shows its shortcuts. */
export const SHOW_LIST_SHORTCUTS_EVENT = "tedix:show-list-shortcuts";

const SHORTCUTS: readonly { keys: readonly string[]; does: string }[] = [
	{ keys: ["j", "↓"], does: "Highlight the next row" },
	{ keys: ["k", "↑"], does: "Highlight the previous row" },
	{ keys: ["Enter"], does: "Open the highlighted row" },
	{ keys: ["?"], does: "Show or hide this list" },
];

function ShortcutsSheet({
	open,
	onOpenChange,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
}) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>Keyboard shortcuts</DialogTitle>
					<DialogDescription>
						These work on this list when you are not typing in a field.
					</DialogDescription>
				</DialogHeader>
				<ul className="grid gap-2">
					{SHORTCUTS.map((shortcut) => (
						<li
							key={shortcut.does}
							className="flex items-center justify-between gap-4"
						>
							<span>{shortcut.does}</span>
							<span className="flex gap-1">
								{shortcut.keys.map((key) => (
									<Kbd key={key}>{key}</Kbd>
								))}
							</span>
						</li>
					))}
				</ul>
			</DialogContent>
		</Dialog>
	);
}

/**
 * j/k and arrow keys move a highlight through rows, Enter opens the
 * highlighted row's link, and ? lists the shortcuts. Rows must carry
 * `data-list-row`; the highlighted one gets `data-active`.
 */
export function useListShortcuts(ids: readonly string[]): {
	activeId: string | undefined;
	sheet: ReactNode;
} {
	const [activeId, setActiveId] = useState<string>();
	const [helpOpen, setHelpOpen] = useState(false);
	const key = ids.join("\n");

	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.altKey || e.ctrlKey || e.metaKey || shouldIgnorePageShortcut(e))
				return;
			if (e.key === "?") {
				e.preventDefault();
				setHelpOpen((open) => !open);
				return;
			}
			const list = key ? key.split("\n") : [];
			if (!list.length) return;
			const step =
				e.key === "j" || e.key === "ArrowDown"
					? 1
					: e.key === "k" || e.key === "ArrowUp"
						? -1
						: 0;
			if (step) {
				e.preventDefault();
				setActiveId((current) => {
					const at = current ? list.indexOf(current) : -1;
					const next =
						at < 0
							? step > 0
								? 0
								: list.length - 1
							: Math.max(0, Math.min(list.length - 1, at + step));
					return list[next];
				});
				return;
			}
			if (e.key === "Enter" && !e.repeat) {
				const target = e.target;
				// Enter on a focused link or button keeps its own meaning.
				if (
					target instanceof HTMLElement &&
					target.closest("a, button, summary")
				)
					return;
				const row = [
					...document.querySelectorAll<HTMLElement>("[data-list-row]"),
				].find((el) => el.hasAttribute("data-active"));
				const link = row?.querySelector<HTMLAnchorElement>("a[href]");
				if (link) {
					e.preventDefault();
					link.click();
				}
			}
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [key]);

	useEffect(() => {
		const show = () => setHelpOpen(true);
		window.addEventListener(SHOW_LIST_SHORTCUTS_EVENT, show);
		return () => window.removeEventListener(SHOW_LIST_SHORTCUTS_EVENT, show);
	}, []);

	useEffect(() => {
		if (!activeId) return;
		// A list may draw a row twice (table and phone list); the hidden one ignores this.
		for (const row of document.querySelectorAll("[data-list-row][data-active]"))
			row.scrollIntoView?.({ block: "nearest" });
	}, [activeId]);

	return {
		activeId: activeId && ids.includes(activeId) ? activeId : undefined,
		sheet: <ShortcutsSheet open={helpOpen} onOpenChange={setHelpOpen} />,
	};
}

/** Props for a table row that takes part in the list shortcuts. */
export function listRowProps(id: string, activeId: string | undefined) {
	return {
		"data-list-row": "",
		...(id === activeId ? { "data-active": "" } : {}),
		className: id === activeId ? "bg-kumo-tint" : undefined,
	};
}
