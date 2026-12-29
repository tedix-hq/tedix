"use client";

import { ContextMenu as ContextMenuPrimitive } from "@cloudflare/kumo/primitives/context-menu";
import type * as React from "react";

import { cn } from "@/lib/utils";
import { overlayItemClasses, overlayMenuClasses } from "./overlay-styles";

/*
 * Right-click menu on Base UI's context-menu primitive, styled to match the
 * dropdown adapter so both menus read as one family.
 */
const ContextMenu = ContextMenuPrimitive.Root;
const ContextMenuTrigger = ContextMenuPrimitive.Trigger;

function ContextMenuContent({
	className,
	children,
}: {
	className?: string;
	children: React.ReactNode;
}) {
	return (
		<ContextMenuPrimitive.Portal>
			<ContextMenuPrimitive.Positioner className="isolate z-(--tedix-layer-dropdown)">
				<ContextMenuPrimitive.Popup
					data-kumo-component="ContextMenu"
					// Lifting the finger that held the row open must not pick what
					// appeared under it: a click counts once a press starts in here.
					onPointerDownCapture={(event) => {
						event.currentTarget.dataset.pressed = "";
					}}
					onClickCapture={(event) => {
						if (event.detail && !("pressed" in event.currentTarget.dataset))
							event.stopPropagation();
					}}
					className={cn(
						overlayMenuClasses,
						"min-w-[min(11rem,var(--available-width,100vw))]",
						className,
					)}
				>
					{children}
				</ContextMenuPrimitive.Popup>
			</ContextMenuPrimitive.Positioner>
		</ContextMenuPrimitive.Portal>
	);
}

function ContextMenuItem({
	className,
	variant = "default",
	shortcut,
	children,
	...props
}: React.ComponentProps<typeof ContextMenuPrimitive.Item> & {
	variant?: "default" | "danger";
	shortcut?: string;
}) {
	return (
		<ContextMenuPrimitive.Item
			className={cn(
				overlayItemClasses,
				"relative flex cursor-default items-center gap-2 wrap-anywhere outline-hidden select-none data-disabled:pointer-events-none data-disabled:opacity-50 data-highlighted:bg-kumo-tint [&>svg]:shrink-0",
				variant === "danger" && "text-kumo-danger",
				className,
			)}
			{...props}
		>
			{children}
			{shortcut ? (
				<span className="ml-auto pl-4 text-kumo-subtle type-tedix-label">
					{shortcut}
				</span>
			) : null}
		</ContextMenuPrimitive.Item>
	);
}

function ContextMenuSeparator() {
	return (
		<ContextMenuPrimitive.Separator className="-mx-1.5 my-1.5 h-px bg-kumo-hairline" />
	);
}

export {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
};
