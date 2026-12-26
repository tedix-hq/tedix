import { Fragment, useContext, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { InfoIcon } from "@phosphor-icons/react";
import { Button } from "@/components/kumo/button";
import { DropdownMenuItem } from "@/components/kumo/dropdown-menu";
import { Kbd } from "@/components/kumo/kbd";
import {
	Sheet,
	SheetContent,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import {
	OsTopbarActionsTargetContext,
	OsTopbarMenuContext,
} from "@/components/os-topbar-actions-context";
import { OS_COPY } from "@/shared/os-copy";
import {
	DecisionRailContext,
	RAIL_SECTIONS,
	type DecisionRailSurface,
} from "./decision-rail-context";
import { useDecisionRail } from "./use-decision-rail";

/** Shared app context: auxiliary information lives outside the decision column. */
export function DecisionContextRail({
	children,
	surface = "feed",
}: {
	children: ReactNode;
	surface?: DecisionRailSurface;
}) {
	const topbarTarget = useContext(OsTopbarActionsTargetContext);
	const menu = useContext(OsTopbarMenuContext);
	const contextTrigger = useRef<HTMLButtonElement>(null);
	const { rail, setTarget, changeOpen, shortcutsOpen, setShortcutsOpen } =
		useDecisionRail(surface);
	const { open, railId, toggle } = rail;
	const shortcutGrid = (
		<div className="fd-shortcut-grid">
			{OS_COPY.feedDeckVisual.shortcutList.map(([key, label]) => (
				<Fragment key={key}>
					<Kbd>{key}</Kbd>
					<span>{label}</span>
				</Fragment>
			))}
		</div>
	);
	// One legend entry point for the whole Deck; cards carry no per-button hints.
	const shortcutHint = surface === "deck" && (
		<p className="fd-shortcut-hint">
			{OS_COPY.feedDeckVisual.shortcutHint[0]} <Kbd>?</Kbd>{" "}
			{OS_COPY.feedDeckVisual.shortcutHint[1]}
		</p>
	);
	const contents = (
		<div
			ref={setTarget}
			className="feed-deck fd-context-sections !rounded-none !bg-transparent !p-0"
		>
			{RAIL_SECTIONS.map((id) => (
				<div key={id} data-rail-slot={id} />
			))}
		</div>
	);
	const trigger = menu ? (
		<DropdownMenuItem onClick={() => changeOpen(true)}>
			<InfoIcon aria-hidden size={18} />
			Info
		</DropdownMenuItem>
	) : (
		<Tooltip>
			<TooltipTrigger
				render={
					<Button
						ref={contextTrigger}
						variant="ghost"
						size="icon-sm"
						aria-label="Decision context"
						aria-haspopup="dialog"
						aria-expanded={open}
						aria-controls={open ? railId : undefined}
						aria-keyshortcuts="I"
						onClick={toggle}
					/>
				}
			>
				<InfoIcon aria-hidden size={20} />
			</TooltipTrigger>
			<TooltipContent>Decision context (I)</TooltipContent>
		</Tooltip>
	);
	return (
		<DecisionRailContext.Provider value={rail}>
			{topbarTarget
				? createPortal(trigger, topbarTarget)
				: menu
					? null
					: trigger}
			<div className="feed-deck fd-context-layout">
				<div className="fd-context-main">{children}</div>
			</div>
			<Sheet open={open} onOpenChange={changeOpen}>
				<SheetContent
					id={railId}
					data-decision-context
					size="md"
					className="gap-8 p-4 max-sm:max-h-[80dvh] sm:p-6"
					showCloseButton={false}
					keepMounted
					finalFocus={menu?.anchor ?? contextTrigger}
				>
					<SheetHeader className="flex-row items-center justify-between p-0 sm:p-0">
						<SheetTitle>Decision context</SheetTitle>
						<Button
							variant="ghost"
							size="sm"
							className="min-h-11"
							aria-label="Close decision context"
							onClick={() => changeOpen(false)}
						>
							Done
						</Button>
					</SheetHeader>
					{contents}
					{shortcutHint}
				</SheetContent>
			</Sheet>
			<Sheet open={shortcutsOpen} onOpenChange={setShortcutsOpen}>
				<SheetContent className="feed-deck fd-shortcut-sheet">
					<SheetHeader>
						<SheetTitle>{OS_COPY.feedDeckVisual.shortcutsTitle}</SheetTitle>
					</SheetHeader>
					{shortcutGrid}
				</SheetContent>
			</Sheet>
		</DecisionRailContext.Provider>
	);
}
