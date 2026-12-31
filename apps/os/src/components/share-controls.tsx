import { germanCopy } from "@/shared/os-copy-de";
import { normalizeResource, RESOURCE_NOUN } from "./share-link-labels";
import {
	ShareLinksPanel,
	type ShareLinksPanelProps,
} from "./share-links-panel";
import { Button } from "@/components/kumo/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { Toolbar } from "@/components/kumo/toolbar";
import { WithTooltip } from "@/components/kumo/tooltip";
import { isLocalSession } from "@/lib/local-inference";
import { Globe, ShareNetwork } from "@phosphor-icons/react";
import { type Ref, useState } from "react";

type ShareControlsProps = ShareLinksPanelProps & {
	resourceName?: string;
	compact?: boolean;
	/** Text of the full-size trigger; "Share" by default. */
	label?: string;
};

/**
 * The one Share button every shareable thing uses: files, documents,
 * sheets, slides, apps and workspaces. Compact is the icon alone.
 */
export function ShareButton(props: {
	buttonRef?: Ref<HTMLButtonElement>;
	compact?: boolean;
	/** Render as a Toolbar.Button so roving tabindex controls focus. */
	inToolbar?: boolean;
	/** Text of the full-size button; "Share" by default. */
	label?: string;
	/** Tooltip for the compact button; "Share" by default. */
	title?: string;
	expanded?: boolean;
	/** Anyone with the link can open it: the button shows a globe. */
	isPublic?: boolean;
	onClick: () => void;
}) {
	// Nobody else can open what is only on this computer.
	if (isLocalSession()) return null;
	const label = props.label ?? germanCopy("Share", "Teilen");
	const Icon = props.isPublic ? Globe : ShareNetwork;
	if (props.inToolbar) {
		return props.compact ? (
			<Toolbar.Button
				ref={props.buttonRef}
				type="button"
				icon={<Icon size={16} />}
				aria-label={label}
				title={props.title ?? label}
				aria-haspopup="dialog"
				aria-expanded={props.expanded}
				onClick={props.onClick}
				data-share-button
			/>
		) : (
			<Toolbar.Button
				ref={props.buttonRef}
				type="button"
				aria-haspopup="dialog"
				aria-expanded={props.expanded}
				onClick={props.onClick}
				data-share-button
			>
				<Icon size={14} />
				{/* A phone has room for the icon only; the name stays readable aloud. */}
				<span className="max-sm:sr-only">{label}</span>
			</Toolbar.Button>
		);
	}
	// The explicit tabIndex keeps the trigger in WebKit's Tab order.
	return props.compact ? (
		<WithTooltip label={props.title ?? label}>
			<Button
				ref={props.buttonRef}
				type="button"
				tabIndex={0}
				variant="ghost"
				size="icon-sm"
				aria-label={label}
				aria-haspopup="dialog"
				aria-expanded={props.expanded}
				onClick={props.onClick}
				data-share-button
			>
				<Icon size={16} />
				<span className="sr-only">{label}</span>
			</Button>
		</WithTooltip>
	) : (
		<Button
			ref={props.buttonRef}
			type="button"
			tabIndex={0}
			variant="secondary"
			size="sm"
			aria-haspopup="dialog"
			aria-expanded={props.expanded}
			title={props.title ?? label}
			onClick={props.onClick}
			data-share-button
		>
			<Icon size={14} />
			{/* A phone has room for the icon only; the name stays readable aloud. */}
			<span className="max-sm:sr-only @max-xl/file-bar:sr-only">{label}</span>
		</Button>
	);
}

/**
 * A Share button that opens the links panel in its own dialog, for pages
 * without a workspace Share dialog (the file library and file detail).
 */
export function ShareControls(props: ShareControlsProps) {
	const [open, setOpen] = useState(false);
	const { compact, label, ...panelProps } = props;
	return (
		<>
			<ShareButton
				compact={compact}
				label={label}
				expanded={open}
				onClick={() => setOpen(true)}
			/>
			<ShareDialog
				{...(panelProps as ShareLinksPanelProps)}
				open={open}
				onOpenChange={setOpen}
			/>
		</>
	);
}

/**
 * The Share dialog on its own, for a page that opens it from somewhere
 * other than a Share button, such as a card's ⋯ menu.
 */
export function ShareDialog(
	props: ShareLinksPanelProps & {
		open: boolean;
		onOpenChange: (open: boolean) => void;
		onOpenChangeComplete?: (open: boolean) => void;
		resourceName?: string;
		finalFocus?: HTMLElement | null;
	},
) {
	const { resourceType } = normalizeResource(props);
	const noun = props.noun ?? RESOURCE_NOUN[resourceType];
	const {
		open,
		onOpenChange,
		onOpenChangeComplete,
		resourceName,
		finalFocus,
		onOpenReview,
		...panelProps
	} = props;
	return (
		<Dialog
			open={open}
			onOpenChange={onOpenChange}
			onOpenChangeComplete={onOpenChangeComplete}
		>
			<DialogContent
				size="sm"
				className={SHARE_DIALOG_CLASS}
				finalFocus={
					finalFocus
						? () => (finalFocus.isConnected ? finalFocus : true)
						: undefined
				}
			>
				<DialogHeader>
					<DialogTitle>
						{germanCopy(`Share this ${noun}`, "Freigabe")}
					</DialogTitle>
					{resourceName && (
						<DialogDescription className="wrap-anywhere">
							{resourceName}
						</DialogDescription>
					)}
				</DialogHeader>
				<ShareLinksPanel
					{...(panelProps as ShareLinksPanelProps)}
					onOpenReview={
						onOpenReview
							? () => {
									onOpenChange(false);
									onOpenReview();
								}
							: undefined
					}
				/>
			</DialogContent>
		</Dialog>
	);
}

/** On phones, Share is a near full-height sheet so its sections fit. */
export const SHARE_DIALOG_CLASS =
	"max-sm:max-h-[calc(var(--viewport-tedix-height)-0.5rem)]";
