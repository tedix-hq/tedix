import { useEffect, useId, useRef, useState, type ContextType } from "react";
import { useQuery } from "@tanstack/react-query";
import { shouldIgnorePageShortcut } from "@/lib/keyboard";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import type {
	DecisionRailContext,
	DecisionRailSurface,
} from "./decision-rail-context";

export function useDecisionRail(surface: DecisionRailSurface) {
	const railId = useId();
	const profile = useQuery(userProfileQueryOptions());
	const key = profile.data?.id
		? `tedix:decision-context:${profile.data.id}`
		: null;
	const [open, setOpen] = useState(false);
	const [shortcutsOpen, setShortcutsOpen] = useState(false);
	const [phone, setPhone] = useState(false);
	const [target, setTarget] = useState<HTMLDivElement | null>(null);
	const [section, setSection] = useState<string>();
	const visited = useRef(new Set<string>());
	useEffect(() => {
		if (!key) return;
		try {
			setOpen(localStorage.getItem(key) === "open");
		} catch {
			setOpen(false);
		}
	}, [key]);
	useEffect(() => {
		const media = matchMedia("(max-width: 639px)");
		const update = () => setPhone(media.matches);
		update();
		media.addEventListener("change", update);
		return () => media.removeEventListener("change", update);
	}, []);
	const changeOpen = (value: boolean) => {
		setOpen(value);
		if (!value) setSection(undefined);
		if (key)
			try {
				localStorage.setItem(key, value ? "open" : "closed");
			} catch {
				/* Browser storage may be disabled. */
			}
	};
	useEffect(() => {
		const shortcut = (event: KeyboardEvent) => {
			if (
				shortcutsOpen ||
				(surface === "feed" && event.key === "?") ||
				(event.key.toLowerCase() !== "i" && event.key !== "?") ||
				event.metaKey ||
				event.ctrlKey ||
				event.altKey ||
				shouldIgnorePageShortcut(event)
			)
				return;
			event.preventDefault();
			if (event.key === "?") {
				setShortcutsOpen(true);
			} else changeOpen(!open);
		};
		document.addEventListener("keydown", shortcut);
		return () => document.removeEventListener("keydown", shortcut);
	}, [open, key, shortcutsOpen, surface]);
	useEffect(() => {
		if (!open || !target) return;
		const container = target.closest<HTMLElement>("[data-decision-context]");
		const node = section
			? target.querySelector<HTMLElement>(`[data-context-section="${section}"]`)
			: null;
		if (!container) return;
		if (node)
			container.scrollTop +=
				node.getBoundingClientRect().top -
				container.getBoundingClientRect().top -
				parseFloat(getComputedStyle(container).paddingTop);
		else container.scrollTop = 0;
	}, [open, section, target]);

	const rail: NonNullable<ContextType<typeof DecisionRailContext>> = {
		target,
		surface,
		open,
		phone,
		toggle: () => changeOpen(!open),
		activeSection: section,
		railId,
		openSection: (id) => {
			if (id === "shortcuts") {
				setShortcutsOpen(true);
				return;
			}
			setSection(id);
			changeOpen(true);
		},
		openedBefore: (id) => {
			if (open) visited.current.add(id);
			return visited.current.has(id);
		},
	};
	return { rail, setTarget, changeOpen, shortcutsOpen, setShortcutsOpen };
}
