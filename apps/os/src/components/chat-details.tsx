import { X } from "@phosphor-icons/react";
import { type ReactNode, useContext } from "react";
import { createPortal } from "react-dom";
import { Button } from "@/components/kumo/button";
import {
	Sheet,
	SheetContent,
	SheetHeader,
	SheetTitle,
} from "@/components/kumo/sheet";
import { Text } from "@/components/kumo/text";
import { useMediaQuery } from "@/lib/use-media-query";
import { ChatReadingContext, DETAILS_DESKTOP } from "./chat-reading-context";

/** A chat outside the Chat page; it has no side panel, so its details are a sheet. */
export function ChatDetailsSheet({
	open,
	onOpenChange,
	children,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	children: ReactNode;
}) {
	return (
		<Sheet open={open} onOpenChange={onOpenChange}>
			<SheetContent>
				<SheetHeader>
					<SheetTitle>Chat details</SheetTitle>
				</SheetHeader>
				<div className="grid gap-4 p-4">{children}</div>
			</SheetContent>
		</Sheet>
	);
}

export function ChatDetails({ children }: { children: ReactNode }) {
	const reading = useContext(ChatReadingContext);
	const desktop = useMediaQuery(DETAILS_DESKTOP);
	if (!reading) return null;
	const close = () => reading.setDetailsOpen(false);
	if (desktop) {
		if (!reading.detailsTarget || !reading.detailsOpen) return null;
		return createPortal(
			<aside
				id="chat-details-panel"
				aria-label="Chat details"
				className="w-72 shrink-0 overflow-y-auto border-kumo-line border-s px-4 pb-4"
			>
				<div className="sticky top-0 z-10 flex items-center justify-between gap-2 bg-kumo-base py-2">
					<Text as="h2" role="section">
						Chat details
					</Text>
					<Button
						aria-label="Close chat details"
						onClick={() => {
							close();
							reading.detailsTrigger.current?.focus();
						}}
						size="icon-sm"
						variant="ghost"
					>
						<X aria-hidden />
					</Button>
				</div>
				<div className="grid gap-4">{children}</div>
			</aside>,
			reading.detailsTarget,
		);
	}
	return (
		<Sheet
			side="bottom"
			open={reading.detailsOpen}
			onOpenChange={reading.setDetailsOpen}
		>
			<SheetContent
				id="chat-details-panel"
				finalFocus={() => reading.detailsTrigger.current}
			>
				<SheetHeader>
					<SheetTitle>Chat details</SheetTitle>
				</SheetHeader>
				<div className="grid gap-4 p-4">{children}</div>
			</SheetContent>
		</Sheet>
	);
}

export function ChatDetailsSection({
	title,
	empty,
	action,
	children,
}: {
	title: string;
	empty?: string;
	action?: ReactNode;
	children?: ReactNode;
}) {
	if (!children && !action && !empty) return null;
	return (
		<section className="grid min-w-0 gap-1">
			<div className="flex items-center justify-between gap-2">
				<Text as="h3" role="label">
					{title}
				</Text>
				{action}
			</div>
			{children ??
				(empty ? (
					<Text role="caption" tone="secondary">
						{empty}
					</Text>
				) : null)}
		</section>
	);
}
