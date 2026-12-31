import { germanCopy } from "@/shared/os-copy-de";
import "./canvas-pane-switcher.css";
import {
	ChatCircle,
	Folder,
	List,
	MagnifyingGlass,
} from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import {
	Sheet,
	SheetContent,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import {
	OS_SHELL_NAVIGATION_SECTIONS,
	OS_SHELL_HOME_NAVIGATION,
} from "@/lib/os-shell-navigation";
import { TabBarContent } from "@/components/tab-bar-content";
import type { CanvasMobilePane } from "@/lib/canvas-search";

/**
 * The phone's bottom tabs: always Chat and Files. Files holds the workspace's
 * list and whatever opens from it (a file, an app, the Overview, Work or
 * Agents), so no tab comes and goes with what is open.
 */
export type CanvasPhoneTab = "chat" | "files";

export function canvasPhoneTab(pane: CanvasMobilePane): CanvasPhoneTab {
	return pane === "chat" ? "chat" : "files";
}

export function CanvasPaneSwitcher({
	tab,
	onChange,
	onOpenSearch,
	unreadChat,
	unreadFiles,
}: {
	tab: CanvasPhoneTab;
	onChange: (tab: CanvasPhoneTab) => void;
	onOpenSearch?: (trigger: HTMLElement) => void;
	unreadChat?: number;
	unreadFiles?: number;
}) {
	const [navigationOpen, setNavigationOpen] = useState(false);
	const navigationTrigger = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		const wide = window.matchMedia?.("(min-width: 960px)");
		const closeOnWide = (event: MediaQueryListEvent) => {
			if (event.matches) setNavigationOpen(false);
		};
		wide?.addEventListener("change", closeOnWide);
		return () => wide?.removeEventListener("change", closeOnWide);
	}, []);

	return (
		<div className="canvas-pane-switcher">
			<Button
				ref={navigationTrigger}
				aria-label={germanCopy("Open navigation", "Navigation öffnen")}
				aria-haspopup="dialog"
				aria-expanded={navigationOpen}
				className="min-h-11 min-w-11 shrink-0"
				onClick={() => setNavigationOpen(true)}
				size="icon"
				variant="ghost"
			>
				<List size={22} aria-hidden />
			</Button>
			<Sheet open={navigationOpen} onOpenChange={setNavigationOpen} side="left">
				<SheetContent
					className="w-80 max-w-[calc(100%-3rem)] sm:max-w-xs"
					finalFocus={navigationTrigger}
				>
					<SheetHeader className="pe-16">
						<SheetTitle>Navigation</SheetTitle>
					</SheetHeader>
					<nav aria-label="OS navigation" className="flex flex-col px-2 pb-4">
						{[
							...OS_SHELL_HOME_NAVIGATION,
							...OS_SHELL_NAVIGATION_SECTIONS.flatMap(
								(section) => section.items,
							),
						].map((item) => (
							<Link
								key={item.id}
								href={item.path}
								onClick={() => setNavigationOpen(false)}
								variant="collection"
								className="px-3 text-kumo-default type-tedix-control"
							>
								{item.label}
							</Link>
						))}
					</nav>
				</SheetContent>
			</Sheet>
			<SegmentedControl
				ariaLabel="Workspace pane"
				className="tab-bar min-w-0 flex-1"
				compact
				fill
				tabBar
				onValueChange={onChange}
				onReselect={tab === "files" ? onChange : undefined}
				options={[
					{
						value: "chat",
						label: (
							<TabBarContent
								icon={
									<ChatCircle
										size={24}
										weight={tab === "chat" ? "fill" : "regular"}
									/>
								}
								label="Chat"
								count={unreadChat || null}
							/>
						),
					},
					{
						value: "files",
						label: (
							<TabBarContent
								icon={
									<Folder
										size={24}
										weight={tab === "files" ? "fill" : "regular"}
									/>
								}
								label={germanCopy("Files", "Dateien")}
								count={unreadFiles || null}
							/>
						),
					},
				]}
				value={tab}
			/>
			{onOpenSearch && (
				<Button
					aria-label={germanCopy("Search", "Suchen")}
					aria-haspopup="dialog"
					className="min-h-11 min-w-11 shrink-0"
					onClick={(event) => onOpenSearch(event.currentTarget)}
					size="icon"
					variant="ghost"
				>
					<MagnifyingGlass size={22} aria-hidden />
				</Button>
			)}
		</div>
	);
}
