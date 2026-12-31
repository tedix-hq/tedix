import {
	ChatCircleDots,
	Monitor,
	PictureInPicture,
	Plus,
	X,
} from "@phosphor-icons/react";
import { type ReactNode, type Ref, useEffect, useRef } from "react";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { Text } from "@/components/kumo/text";
import { germanCopy } from "@/shared/os-copy-de";
import { RecordingIcon } from "./person-browser-tabs";

export type SideChatTab = { id: string; title?: string | null };

/** The Browser and side chat tabs of the panel beside a chat, and its plus menu. */
export function SidePanelTabs({
	browser,
	browserLive,
	macBrowser = false,
	browserRecording = false,
	sideChats,
	closedSideChats,
	shown,
	compact = false,
	leadingTabs,
	customPicker,
	leadingItems,
	trailingTabs,
	trailingItems,
	canOpenBrowser = false,
	onDockBrowser,
	onFloatBrowser,
	onShowBrowser,
	onNewSideChat,
	onShowSideChat,
	onCloseSideChat,
}: {
	/** The live browser has a tab here. */
	browser: boolean;
	browserLive: boolean;
	/** The browser is a window of Tedix Desktop, so its tab floats, not closes. */
	macBrowser?: boolean;
	/** Tedix Desktop records the browser's page as a video. */
	browserRecording?: boolean;
	sideChats: readonly SideChatTab[];
	closedSideChats: readonly SideChatTab[];
	/** "browser", the id of a side chat, or nothing of these. */
	shown: string | null | undefined;
	/** Beside open files a tab behind the others shows its icon only. */
	compact?: boolean;
	/** Tabs and menu items of the host, before these. */
	leadingTabs?: ReactNode;
	customPicker?: boolean;
	leadingItems?: ReactNode;
	/** Tabs and menu items of the host, after these. */
	trailingTabs?: ReactNode;
	trailingItems?: ReactNode;
	/** The Browser tab can start a browser, so it is offered without a live one. */
	canOpenBrowser?: boolean;
	onDockBrowser: () => void;
	onFloatBrowser: () => void;
	onShowBrowser: () => void;
	/** Absent when no side chat can start now. */
	onNewSideChat: (() => void) | undefined;
	onShowSideChat: (id: string) => void;
	onCloseSideChat: (id: string) => void;
}) {
	return (
		<>
			<div
				role="tablist"
				aria-label={germanCopy("Side panel tabs", "Tabs der Seitenleiste")}
				className="flex min-w-0 items-center gap-1 overflow-x-auto"
			>
				{leadingTabs}
				{browser ? (
					<PanelTab
						active={shown === "browser"}
						icon={
							browserRecording ? <RecordingIcon /> : <Monitor aria-hidden />
						}
						iconOnly={compact && shown !== "browser"}
						label="Browser"
						live={browserLive}
						closeLabel={
							macBrowser
								? germanCopy(
										"Float browser over chat",
										"Browser über dem Chat anzeigen",
									)
								: germanCopy("Close browser tab", "Browser-Tab schließen")
						}
						closeIcon={
							macBrowser ? <PictureInPicture aria-hidden /> : <X aria-hidden />
						}
						onSelect={onShowBrowser}
						onClose={onFloatBrowser}
					/>
				) : null}
				{sideChats.map((tab) => (
					<PanelTab
						key={tab.id}
						active={shown === tab.id}
						icon={<ChatCircleDots aria-hidden />}
						iconOnly={compact && shown !== tab.id}
						label={tab.title || germanCopy("Side chat", "Nebenchat")}
						closeLabel={germanCopy(
							"Close side chat tab",
							"Nebenchat-Tab schließen",
						)}
						closeIcon={<X aria-hidden />}
						onSelect={() => onShowSideChat(tab.id)}
						onClose={() => onCloseSideChat(tab.id)}
						closeOnMiddleClick
					/>
				))}
				{trailingTabs}
			</div>
			<SidePanelMenu
				customPicker={customPicker}
				leadingItems={leadingItems}
				trailingItems={trailingItems}
				onDockBrowser={
					!browser && (browserLive || canOpenBrowser)
						? onDockBrowser
						: undefined
				}
				browserLive={browserLive}
				closedSideChats={closedSideChats}
				onNewSideChat={onNewSideChat}
				onShowSideChat={onShowSideChat}
			/>
		</>
	);
}

/** The plus menu that opens a browser or a side chat in the panel. */
export function SidePanelMenu({
	customPicker,
	leadingItems,
	trailingItems,
	onDockBrowser,
	browserLive = false,
	closedSideChats,
	onNewSideChat,
	onShowSideChat,
}: {
	/** Menu items of the host, before these. */
	customPicker?: boolean;
	leadingItems?: ReactNode;
	/** Menu items of the host, after these. */
	trailingItems?: ReactNode;
	/** Absent while there is no tedi browser to add. */
	onDockBrowser?: () => void;
	browserLive?: boolean;
	closedSideChats: readonly SideChatTab[];
	/** Absent when no side chat can start now. */
	onNewSideChat: (() => void) | undefined;
	onShowSideChat: (id: string) => void;
}) {
	return (
		<DropdownMenu>
			<DropdownMenuTrigger
				render={
					<Button
						aria-label={germanCopy("Add a tab", "Tab hinzufügen")}
						size="icon-sm"
						variant="ghost"
					/>
				}
			>
				<Plus aria-hidden />
			</DropdownMenuTrigger>
			<DropdownMenuContent align="start">
				{leadingItems}
				{onDockBrowser ? (
					<DropdownMenuItem onClick={onDockBrowser}>
						<Monitor aria-hidden />
						{browserLive
							? germanCopy("Dock Tedi browser", "Tedi-Browser andocken")
							: "Browser"}
					</DropdownMenuItem>
				) : null}
				{!customPicker ? (
					<DropdownMenuItem disabled={!onNewSideChat} onClick={onNewSideChat}>
						<ChatCircleDots aria-hidden />
						{germanCopy("Side chat", "Nebenchat")}
					</DropdownMenuItem>
				) : null}
				{closedSideChats.map((tab) => (
					<DropdownMenuItem key={tab.id} onClick={() => onShowSideChat(tab.id)}>
						{germanCopy(
							`Reopen ${tab.title || "Side chat"}`,
							`${tab.title || "Nebenchat"} erneut öffnen`,
						)}
					</DropdownMenuItem>
				))}
				{trailingItems}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function PanelTab({
	active,
	icon,
	iconOnly,
	label,
	live = false,
	closeLabel,
	closeIcon,
	onSelect,
	onClose,
	closeOnMiddleClick = false,
}: {
	active: boolean;
	icon: ReactNode;
	iconOnly: boolean;
	label: string;
	live?: boolean;
	closeLabel: string;
	closeIcon: ReactNode;
	onSelect: () => void;
	onClose: () => void;
	closeOnMiddleClick?: boolean;
}) {
	const item = useRef<HTMLSpanElement>(null);
	useEffect(() => {
		if (active)
			item.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
	}, [active, label]);
	return (
		<span
			ref={item}
			className={`flex shrink-0 items-center rounded-md ${active ? "bg-kumo-tint" : ""}`}
		>
			<Button
				role="tab"
				aria-selected={active}
				aria-label={iconOnly ? label : undefined}
				title={iconOnly ? label : undefined}
				size="sm"
				variant="ghost"
				className="min-w-0"
				onClick={onSelect}
				onMouseDown={(event) => {
					if (closeOnMiddleClick && event.button === 1) event.preventDefault();
				}}
				onAuxClick={(event) => {
					if (!closeOnMiddleClick || event.button !== 1) return;
					event.preventDefault();
					event.stopPropagation();
					onClose();
				}}
			>
				{icon}
				{iconOnly ? null : <span className="max-w-32 truncate">{label}</span>}
				{live ? (
					<span className="size-2 shrink-0 rounded-full bg-kumo-success" />
				) : null}
			</Button>
			{iconOnly ? null : (
				<Button
					aria-label={closeLabel}
					size="icon-sm"
					variant="ghost"
					onClick={onClose}
				>
					{closeIcon}
				</Button>
			)}
		</span>
	);
}

/**
 * Where a docked live browser renders. It stays mounted while another tab
 * shows, so the page in it keeps running instead of loading again.
 */
export function SidePanelBrowser({
	hidden,
	live,
	macSlot = false,
	idle,
	targetRef,
}: {
	hidden: boolean;
	live: boolean;
	/** Tedix Desktop lays its own browser window over this element. */
	macSlot?: boolean;
	/** Shown while no browser is live, in place of the hint. */
	idle?: ReactNode;
	targetRef: Ref<HTMLDivElement>;
}) {
	return (
		<div
			role="tabpanel"
			aria-label="Browser"
			hidden={hidden}
			className="relative min-h-0 flex-1"
		>
			<div
				ref={targetRef}
				className={
					live ? "absolute inset-0" : "pointer-events-none absolute inset-0"
				}
				data-tedix-desktop-browser-slot={macSlot ? "" : undefined}
			/>
			{live ? null : idle !== undefined ? (
				idle
			) : (
				<Text
					className="absolute inset-0 grid place-items-center p-6 text-center"
					role="caption"
					tone="secondary"
				>
					{germanCopy(
						"No browser is open in this chat. Ask for a page to be opened and it shows here.",
						"In diesem Chat ist kein Browser geöffnet. Bitte darum, eine Seite zu öffnen, damit sie hier erscheint.",
					)}
				</Text>
			)}
		</div>
	);
}
