"use client";

import { Drawer as SheetPrimitive } from "@cloudflare/kumo/primitives/drawer";
import { XIcon } from "@phosphor-icons/react";
import type * as React from "react";
import { createContext, useContext } from "react";
import { useIsDesktop } from "@/lib/use-overlay-desktop";

import { cn } from "@/lib/utils";
import { germanCopy } from "@/shared/os-copy-de";
import { Button } from "./button";
import { EditsContext, useKeepEdits, useRememberFields } from "./keep-edits";

type SheetSide = "top" | "right" | "bottom" | "left";
type SheetSize = "sm" | "md" | "lg" | "xl" | "2xl";

const swipeDirectionBySide: Record<
	SheetSide,
	"up" | "right" | "down" | "left"
> = {
	top: "up",
	right: "right",
	bottom: "down",
	left: "left",
};

const sheetSizeClasses: Record<SheetSize, string> = {
	sm: "sm:max-w-sm",
	md: "sm:max-w-md",
	lg: "sm:max-w-lg",
	xl: "sm:max-w-xl",
	"2xl": "sm:max-w-2xl",
};

const sheetSideClasses: Record<SheetSide, string> = {
	right:
		"top-(--viewport-tedix-top) right-0 h-(--viewport-tedix-height) w-full shadow-tedix-drawer [transform:translate3d(var(--drawer-swipe-movement-x,0px),0,0)] data-starting-style:[transform:translate3d(100%,0,0)] data-ending-style:[transform:translate3d(100%,0,0)]",
	left: "top-(--viewport-tedix-top) left-0 h-(--viewport-tedix-height) w-full shadow-tedix-drawer-left [transform:translate3d(var(--drawer-swipe-movement-x,0px),0,0)] data-starting-style:[transform:translate3d(-100%,0,0)] data-ending-style:[transform:translate3d(-100%,0,0)]",
	top: "inset-x-0 top-(--viewport-tedix-top) shadow-tedix-overlay [transform:translate3d(0,var(--drawer-swipe-movement-y,0px),0)] data-starting-style:[transform:translate3d(0,-100%,0)] data-ending-style:[transform:translate3d(0,-100%,0)]",
	bottom:
		"inset-x-0 bottom-(--viewport-tedix-bottom) max-h-[calc(var(--viewport-tedix-height)-max(0.5rem,env(safe-area-inset-top)))] rounded-t-xl pb-[max(0px,calc(env(safe-area-inset-bottom)-var(--viewport-tedix-bottom)))] shadow-tedix-overlay [transform:translate3d(0,var(--drawer-swipe-movement-y,0px),0)] data-starting-style:[transform:translate3d(0,100%,0)] data-ending-style:[transform:translate3d(0,100%,0)]",
};

const SheetSideContext = createContext<SheetSide | null>(null);

/*
 * Every Tedix Sheet runs on Kumo's Drawer primitive (`@cloudflare/kumo/primitives/drawer`).
 * On phones (< 640px) the sheet opens from the bottom with a grab handle and
 * swipe-down-to-dismiss; on desktop it opens from the right edge. Callers do
 * not pick `side` by screen size; `side` stays optional for an explicit edge.
 */
function Sheet({
	side,
	swipeDirection,
	...props
}: SheetPrimitive.Root.Props & {
	side?: SheetSide;
}) {
	const isDesktop = useIsDesktop();
	const resolvedSide = side ?? (isDesktop ? "right" : "bottom");
	const { edits, onOpenChange } = useKeepEdits(props.onOpenChange);
	return (
		<SheetSideContext.Provider value={resolvedSide}>
			<EditsContext value={edits}>
				<SheetPrimitive.Root
					swipeDirection={swipeDirection ?? swipeDirectionBySide[resolvedSide]}
					{...props}
					onOpenChange={onOpenChange}
				/>
			</EditsContext>
		</SheetSideContext.Provider>
	);
}

function SheetPortal(props: SheetPrimitive.Portal.Props) {
	return <SheetPrimitive.Portal {...props} />;
}

/*
 * Backdrop and viewport share the overlay rung of the stacking ladder in
 * `@tedix/design-tokens`; the popup wins over its own scrim by portal order,
 * and a dialog opened from a Sheet stacks above it.
 */
function SheetOverlay({ className, ...props }: SheetPrimitive.Backdrop.Props) {
	return (
		<SheetPrimitive.Backdrop
			forceRender
			className={cn(
				"fixed inset-0 z-(--tedix-layer-overlay) bg-kumo-recessed opacity-80 transition-opacity duration-[450ms] ease-[cubic-bezier(0.32,0.72,0,1)] data-[ending-style]:opacity-0 data-[ending-style]:duration-[calc(var(--drawer-swipe-strength)*400ms)] data-[starting-style]:opacity-0 data-[swiping]:duration-0 motion-reduce:transition-none sm:duration-200 sm:data-[ending-style]:duration-200",
				className,
			)}
			{...props}
		/>
	);
}

function SheetContent({
	className,
	children,
	side,
	size = "sm",
	showCloseButton = true,
	keepMounted = false,
	...props
}: SheetPrimitive.Popup.Props & {
	side?: SheetSide;
	size?: SheetSize;
	showCloseButton?: boolean;
	keepMounted?: boolean;
}) {
	const isDesktop = useIsDesktop();
	const contextSide = useContext(SheetSideContext);
	const rememberFields = useRememberFields();
	const resolvedSide = side ?? contextSide ?? (isDesktop ? "right" : "bottom");
	return (
		<SheetPortal keepMounted={keepMounted}>
			<SheetOverlay />
			<SheetPrimitive.Viewport
				data-base-ui-swipe-ignore={isDesktop ? "" : undefined}
				className="fixed inset-0 z-(--tedix-layer-overlay)"
			>
				<SheetPrimitive.Popup
					data-kumo-component="Sheet"
					data-side={resolvedSide}
					onFocusCapture={rememberFields}
					className={cn(
						"os-sheet fixed z-(--tedix-layer-overlay) flex min-h-0 max-h-(--viewport-tedix-height) flex-col overflow-y-auto overscroll-contain bg-kumo-base text-kumo-default outline-none ring ring-kumo-line will-change-transform max-sm:pr-[env(safe-area-inset-right)] max-sm:pl-[env(safe-area-inset-left)]",
						"transition-[transform,opacity] duration-[450ms] ease-[cubic-bezier(0.32,0.72,0,1)] data-[ending-style]:duration-[calc(var(--drawer-swipe-strength)*400ms)] data-[swiping]:duration-0 data-[swiping]:select-none motion-reduce:transition-none sm:duration-tedix-structural sm:ease-tedix-standard sm:data-[ending-style]:duration-tedix-structural",
						sheetSideClasses[resolvedSide],
						(resolvedSide === "right" || resolvedSide === "left") &&
							sheetSizeClasses[size],
						className,
					)}
					{...props}
				>
					{showCloseButton && (
						<div className="pointer-events-none sticky top-0 z-20 h-0 shrink-0">
							<SheetPrimitive.Close
								render={
									<Button
										aria-label={germanCopy("Close", "Schließen")}
										className="pointer-events-auto absolute top-3 right-3 min-h-11 min-w-11"
										size="icon-sm"
										variant="ghost"
									/>
								}
							>
								<XIcon aria-hidden className="size-4" />
							</SheetPrimitive.Close>
						</div>
					)}
					{resolvedSide === "bottom" && (
						<div aria-hidden className="flex shrink-0 justify-center pt-2 pb-1">
							<div className="h-1 w-10 rounded-full bg-kumo-fill" />
						</div>
					)}
					{children}
				</SheetPrimitive.Popup>
			</SheetPrimitive.Viewport>
		</SheetPortal>
	);
}

/** Use alongside SheetHeader to keep the close control and header above the scroll area. */
function SheetBody({
	className,
	...props
}: React.ComponentProps<typeof SheetPrimitive.Content>) {
	return (
		<SheetPrimitive.Content
			data-slot="sheet-body"
			className={cn(
				"min-h-0 min-w-0 flex-auto overflow-y-auto overscroll-contain [scroll-padding-block:0.75rem]",
				className,
			)}
			{...props}
		/>
	);
}

function SheetHeader({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="sheet-header"
			className={cn("flex flex-col gap-1.5 p-4 sm:p-6", className)}
			{...props}
		/>
	);
}

function SheetTitle({ className, ...props }: SheetPrimitive.Title.Props) {
	return (
		<SheetPrimitive.Title
			className={cn(
				"font-semibold text-kumo-strong type-tedix-dialog",
				className,
			)}
			{...props}
		/>
	);
}

function SheetDescription({
	className,
	...props
}: SheetPrimitive.Description.Props) {
	return (
		<SheetPrimitive.Description
			className={cn("text-kumo-subtle type-tedix-body", className)}
			{...props}
		/>
	);
}

export {
	Sheet,
	SheetBody,
	SheetContent,
	SheetDescription,
	SheetHeader,
	SheetTitle,
	type SheetSide,
	type SheetSize,
};
