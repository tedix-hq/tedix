"use client";

import { LayerCard } from "@cloudflare/kumo/components/layer-card";
import {
	LayerDialog,
	type LayerDialogRootProps,
} from "@cloudflare/kumo/components/layer-dialog";
import { Drawer } from "@cloudflare/kumo/primitives/drawer";
import { XIcon } from "@phosphor-icons/react";
import type * as React from "react";
import { useLayoutEffect, useRef } from "react";
import { useIsDesktop } from "@/lib/use-overlay-desktop";

import { cn } from "@/lib/utils";
import { germanCopy } from "@/shared/os-copy-de";
import { Button } from "./button";
import { EditsContext, useKeepEdits, useRememberFields } from "./keep-edits";

/*
 * Every Tedix dialog runs on Kumo's LayerDialog: `LayerDialog.Root` /
 * `LayerDialog.Alert` own the open state, focus trap, Escape, initial and
 * final focus, scroll lock, pointer-dismissal rules and nesting (Base UI
 * Drawer). On phones (< 640px, Kumo's breakpoint) the popup is a bottom drawer
 * with a grab handle and swipe-to-dismiss; on desktop it is a centred card.
 *
 * `LayerDialog.Content` itself is strict-slot (exactly one direct Title and
 * Body, one Action). The product's dialogs are free-form — forms wrap their
 * footers, confirm footers carry several controls — so the surface below
 * composes the same Kumo drawer parts and LayerCard shell with LayerDialog's
 * geometry, and keeps the slot-free adapter API callers already use.
 *
 * Backdrop and viewport share the overlay rung of the stacking ladder, so a
 * dialog opened from a Sheet (the same rung, earlier in the DOM) sits above it.
 */

type DialogSize = "sm" | "base" | "lg" | "xl";

const dialogSizeClasses: Record<DialogSize, string> = {
	sm: "sm:max-w-md",
	base: "sm:max-w-xl",
	lg: "sm:max-w-2xl",
	xl: "sm:max-w-3xl",
};

type DialogSurfaceProps = Omit<
	React.ComponentProps<typeof Drawer.Popup>,
	"children" | "className" | "render"
> & {
	children?: React.ReactNode;
	className?: string;
	container?: React.ComponentProps<typeof Drawer.Portal>["container"];
	size?: DialogSize;
	alert?: boolean;
	closeButton?: boolean;
};

function DialogSurface({
	alert = false,
	children,
	className,
	closeButton = false,
	container,
	size = "base",
	...props
}: DialogSurfaceProps) {
	const isDesktop = useIsDesktop();
	const rememberFields = useRememberFields();
	return (
		<Drawer.Portal container={container}>
			<Drawer.Backdrop
				forceRender
				data-slot="dialog-backdrop"
				className="fixed inset-0 z-(--tedix-layer-overlay) bg-kumo-recessed opacity-80 transition-opacity duration-[450ms] ease-[cubic-bezier(0.32,0.72,0,1)] data-[ending-style]:opacity-0 data-[ending-style]:duration-[calc(var(--drawer-swipe-strength)*400ms)] data-[starting-style]:opacity-0 data-[swiping]:duration-0 motion-reduce:transition-none sm:duration-200 sm:data-[ending-style]:duration-200"
			/>
			<Drawer.Viewport
				data-base-ui-swipe-ignore={isDesktop || alert ? "" : undefined}
				className="fixed inset-x-0 top-(--viewport-tedix-top) z-(--tedix-layer-overlay) flex h-(--viewport-tedix-height) items-end justify-center sm:items-center sm:px-4 sm:py-6"
			>
				<Drawer.Popup
					data-slot="dialog-popup"
					data-close-button={closeButton ? "" : undefined}
					render={alert ? <div role="alertdialog" /> : <div />}
					className={cn(
						// Phone: a bottom drawer above the software keyboard and home indicator.
						"flex max-h-[calc(100%-max(0.5rem,env(safe-area-inset-top)))] min-h-0 w-full max-w-none transform-gpu outline-none will-change-transform",
						"[transform:translate3d(0,var(--drawer-swipe-movement-y,0px),0)] transition-[transform,opacity] duration-[450ms] ease-[cubic-bezier(0.32,0.72,0,1)] data-[ending-style]:[transform:translate3d(0,100%,0)] data-[ending-style]:duration-[calc(var(--drawer-swipe-strength)*400ms)] data-[starting-style]:[transform:translate3d(0,100%,0)] data-[swiping]:duration-0 data-[swiping]:select-none motion-reduce:transition-none",
						// Desktop: a centred card that fades and lifts in.
						"sm:max-h-full sm:[transform:translate3d(0,0,0)] sm:duration-200 sm:data-[ending-style]:[transform:translate3d(0,8px,0)] sm:data-[ending-style]:opacity-0 sm:data-[ending-style]:duration-200 sm:data-[starting-style]:[transform:translate3d(0,8px,0)] sm:data-[starting-style]:opacity-0",
						dialogSizeClasses[size],
						className,
					)}
					{...props}
				>
					<LayerCard
						onFocusCapture={rememberFields}
						className="flex min-h-0 w-full flex-col overflow-hidden rounded-none rounded-t-xl bg-kumo-elevated p-1.5 shadow-tedix-overlay sm:p-0 max-sm:border-t max-sm:border-kumo-hairline max-sm:pr-[max(0.375rem,env(safe-area-inset-right))] max-sm:pb-[max(0.375rem,calc(env(safe-area-inset-bottom)-var(--viewport-tedix-bottom)))] max-sm:pl-[max(0.375rem,env(safe-area-inset-left))] sm:rounded-xl"
					>
						{!isDesktop && !alert && (
							<div
								aria-hidden
								className="flex shrink-0 justify-center pt-1 pb-1.5"
							>
								<div className="h-1 w-10 rounded-full bg-kumo-fill" />
							</div>
						)}
						<LayerCard.Primary className="min-h-0 flex-1 gap-0 rounded-md p-0 sm:rounded-none">
							<Drawer.Content
								data-slot="dialog-body"
								className="grid min-h-0 min-w-0 flex-1 grid-cols-1 gap-4 overflow-y-auto overscroll-contain p-4 [scrollbar-gutter:stable] [scroll-padding-block:8rem] sm:p-5"
							>
								{children}
							</Drawer.Content>
							{closeButton && (
								<Drawer.Close
									render={
										<Button
											aria-label={germanCopy("Close", "Schließen")}
											className="absolute top-2 right-[max(0.5rem,env(safe-area-inset-right))] z-20 max-sm:min-h-11 max-sm:min-w-11 sm:top-4 sm:right-4"
											size="icon-sm"
											variant="ghost"
										/>
									}
								>
									<XIcon aria-hidden className="size-4" />
								</Drawer.Close>
							)}
						</LayerCard.Primary>
					</LayerCard>
				</Drawer.Popup>
			</Drawer.Viewport>
		</Drawer.Portal>
	);
}

/*
 * A full-bleed modal for stage-themed takeovers such as present mode: the same
 * Base UI popup (focus trap, Escape, scroll lock, focus return) without the
 * card, backdrop or drawer swipe. The caller supplies the surface classes.
 */
function DialogStage({
	children,
	className,
	container,
	...props
}: Omit<
	React.ComponentProps<typeof Drawer.Popup>,
	"children" | "className" | "render"
> & {
	children?: React.ReactNode;
	className?: string;
	container?: React.ComponentProps<typeof Drawer.Portal>["container"];
}) {
	const opener = useRef<HTMLElement | null>(null);
	return (
		<Drawer.Portal container={container}>
			<Drawer.Viewport
				data-base-ui-swipe-ignore=""
				className="fixed inset-0 z-(--tedix-layer-overlay)"
			>
				<Drawer.Popup
					data-slot="dialog-stage"
					render={<div />}
					finalFocus={() =>
						opener.current?.isConnected ? opener.current : true
					}
					className={cn("fixed inset-0 outline-none", className)}
					{...props}
				>
					<RememberOpener opener={opener} returnOnUnmount />
					{children}
				</Drawer.Popup>
			</Drawer.Viewport>
		</Drawer.Portal>
	);
}

function Dialog(props: LayerDialogRootProps) {
	const { edits, onOpenChange } = useKeepEdits(props.onOpenChange);
	return (
		<EditsContext value={edits}>
			<LayerDialog.Root {...props} onOpenChange={onOpenChange} />
		</EditsContext>
	);
}

function DialogTrigger({
	children,
	render,
	...props
}: React.ComponentProps<typeof LayerDialog.Trigger>) {
	return (
		<LayerDialog.Trigger render={render ?? <Button />} {...props}>
			{children}
		</LayerDialog.Trigger>
	);
}

/*
 * A dialog opened from state (no DialogTrigger) has no trigger for Base UI to
 * return focus to, so focus fell to <body> on close. Remember what was focused
 * when the popup mounted and return there, unless the caller names a target.
 */
function RememberOpener({
	opener,
	returnOnUnmount = false,
}: {
	opener: React.RefObject<HTMLElement | null>;
	returnOnUnmount?: boolean;
}) {
	useLayoutEffect(() => {
		const active = document.activeElement;
		opener.current =
			active instanceof HTMLElement && active !== document.body ? active : null;
	}, [opener]);
	// A stage that is unmounted outright (not closed through `open`) never runs
	// Base UI's final focus, so hand focus back when it was dropped on <body>.
	useLayoutEffect(
		() => () => {
			const target = opener.current;
			if (
				returnOnUnmount &&
				target?.isConnected &&
				(!document.activeElement || document.activeElement === document.body)
			)
				target.focus();
		},
		[opener, returnOnUnmount],
	);
	return null;
}

function DialogContent({
	showCloseButton = true,
	finalFocus,
	children,
	...props
}: Omit<DialogSurfaceProps, "alert" | "closeButton"> & {
	showCloseButton?: boolean;
}) {
	const opener = useRef<HTMLElement | null>(null);
	return (
		<DialogSurface
			closeButton={showCloseButton}
			finalFocus={
				finalFocus ??
				(() => (opener.current?.isConnected ? opener.current : true))
			}
			{...props}
		>
			<RememberOpener opener={opener} />
			{children}
		</DialogSurface>
	);
}

/* Header and footer stay pinned while the body scrolls (phones and long forms). */
const stickyHeaderClasses =
	"sticky -top-4 z-10 -mx-4 -mt-4 bg-kumo-base p-4 pr-12 pb-1 wrap-anywhere sm:-top-5 sm:-mx-5 sm:-mt-5 sm:p-5 sm:pr-14 sm:pb-1";
const stickyFooterClasses =
	"sticky -bottom-4 z-10 -mx-4 -mb-4 border-t border-kumo-hairline bg-kumo-base px-4 py-3 sm:-bottom-5 sm:-mx-5 sm:-mb-5 sm:px-5";
const dialogActionsClasses =
	"flex flex-wrap items-center justify-end gap-2 max-sm:[&>button]:flex-1 max-sm:[&>button]:min-h-11 max-sm:[&>button]:max-w-full max-sm:[&>button]:justify-center";

/** Use between a direct DialogHeader and DialogFooter to keep both outside the scroll area. */
function DialogBody({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="dialog-scroll"
			className={cn(
				"min-h-0 min-w-0 overflow-y-auto overscroll-contain px-4 py-2 [scroll-padding-block:0.75rem] sm:px-5",
				className,
			)}
			{...props}
		/>
	);
}

function DialogHeader({ className, ...props }: React.ComponentProps<"div">) {
	return (
		<div
			data-slot="dialog-header"
			className={cn("flex flex-col gap-1.5", stickyHeaderClasses, className)}
			{...props}
		/>
	);
}

function DialogFooter({
	className,
	showCloseButton = false,
	children,
	...props
}: React.ComponentProps<"div"> & { showCloseButton?: boolean }) {
	return (
		<div
			data-slot="dialog-footer"
			className={cn(dialogActionsClasses, stickyFooterClasses, className)}
			{...props}
		>
			{children}
			{showCloseButton && (
				<Drawer.Close render={<Button variant="outline" />}>
					{germanCopy("Close", "Schließen")}
				</Drawer.Close>
			)}
		</div>
	);
}

function DialogTitle({
	className,
	...props
}: React.ComponentProps<typeof Drawer.Title>) {
	return (
		<Drawer.Title
			className={cn(
				"font-semibold text-kumo-strong type-tedix-dialog",
				className,
			)}
			{...props}
		/>
	);
}

function DialogDescription({
	className,
	...props
}: React.ComponentProps<typeof Drawer.Description>) {
	return (
		<Drawer.Description
			className={cn("text-kumo-subtle type-tedix-body", className)}
			{...props}
		/>
	);
}

export {
	Dialog,
	DialogBody,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogStage,
	DialogSurface,
	DialogTitle,
	DialogTrigger,
	dialogActionsClasses,
	stickyFooterClasses,
	stickyHeaderClasses,
};
