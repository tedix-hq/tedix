import { germanCopy } from "@/shared/os-copy-de";
import {
	type KeyboardEvent,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import {
	ContextMenu,
	ContextMenuContent,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuTrigger,
} from "@/components/kumo/context-menu";
import {
	FileText,
	MonitorPlay,
	PresentationChart,
	SquaresFour,
	Table as TableIcon,
	X,
} from "@phosphor-icons/react";
import type { OsOutputKind } from "@tedix/api-contract/schemas/os-output-content";
import { Button } from "@/components/kumo/button";
import { Kbd } from "@/components/kumo/kbd";
import { Tabs, TabsList, TabsTrigger } from "@/components/kumo/tabs";
import { WithTooltip } from "@/components/kumo/tooltip";
import {
	WorkspaceItemRenameInput,
	type WorkspaceMenuItem,
} from "@/components/workspace-item-menu";
import type { CollabParticipant } from "@/collab/presence";
import {
	FilePresenceAvatars,
	presenceByDocKey,
} from "@/components/canvas-presence";
import type { WorkspaceFileMediaKind } from "@tedix/api-contract/schemas/workspace-files";
import {
	outputWorkshopKindLabel,
	WORKSPACE_MEDIA_TYPES,
} from "@/components/output-workshop";
import {
	canvasDocKey,
	type CanvasWorkpieceSelection,
} from "@/lib/canvas-search";

export const CANVAS_WORKPIECE_PANEL_ID = "canvas-workpiece-panel";

export function workspaceShortcutLabel(keys: string): string {
	const apple = /Mac|iPhone|iPad/.test(navigator.platform);
	return apple
		? `⌘${keys.replaceAll("Shift+", "⇧").replaceAll("Alt+", "⌥")}`
		: `Ctrl+${keys}`;
}

export function canvasWorkpieceTabId(doc: CanvasWorkpieceSelection): string {
	return `canvas-workpiece-tab-${encodeURIComponent(canvasDocKey(doc))}`;
}

export function CanvasWorkpieceTabs({
	opened,
	selectedKey,
	gadgets,
	outputs,
	outputEditors,
	repositoryTitles,
	mediaFiles,
	participants,
	rename,
	onClose,
	onCloseOthers,
	onCloseRight,
	onCloseAll,
	onMove,
	onSelect,
}: {
	opened: readonly CanvasWorkpieceSelection[];
	selectedKey: string | null;
	/** Who is in the workspace; a tab shows the people inside its file. */
	participants?: readonly CollabParticipant[];
	gadgets: readonly { id: string; name: string }[];
	outputs: readonly { id: string; title: string; kind: OsOutputKind }[];
	outputEditors: ReadonlyMap<string, string>;
	repositoryTitles?: ReadonlyMap<string, string>;
	mediaFiles?: ReadonlyMap<string, WorkspaceFileMediaKind>;
	rename?: {
		workspaceId: string;
		itemFor: (doc: CanvasWorkpieceSelection) => WorkspaceMenuItem | undefined;
		newEditorId?: string | null;
		onNewEditorRenameFinished?: () => void;
	};
	onClose: (key: string) => void;
	/** Close every tab except this one. */
	onCloseOthers?: (key: string) => void;
	onCloseRight?: (key: string) => void;
	onCloseAll?: () => void;
	/** Put the tab `key` where the tab `beforeKey` is. */
	onMove?: (key: string, beforeKey: string) => void;
	onSelect: (doc: CanvasWorkpieceSelection) => void;
}) {
	const stripRef = useRef<HTMLDivElement>(null);
	const inFiles = useMemo(
		() => presenceByDocKey(participants ?? []),
		[participants],
	);
	const dragging = useRef<string | null>(null);
	const [dropKey, setDropKey] = useState<string | null>(null);
	const [renamingKey, setRenamingKey] = useState<string | null>(null);
	const menuRenameKey = useRef<string | null>(null);
	useEffect(() => {
		const strip = stripRef.current;
		if (!strip) return;
		const reveal = () => {
			const list = strip.querySelector<HTMLElement>('[role="tablist"]');
			const active = strip.querySelector<HTMLElement>("[data-selected]");
			if (!list || !active) return;
			const box = active.getBoundingClientRect();
			const view = list.getBoundingClientRect();
			if (box.right > view.right) list.scrollLeft += box.right - view.right + 8;
			else if (box.left < view.left)
				list.scrollLeft -= view.left - box.left + 8;
		};
		reveal();
		const observer = new ResizeObserver(reveal);
		observer.observe(strip);
		return () => observer.disconnect();
	}, [selectedKey, opened, gadgets, outputs]);
	/**
	 * The Tab primitive owns the roaming stop and the arrow, Home and End keys;
	 * Delete stays local: it closes the focused tab and hands the stop to the
	 * neighbour the shell selects next.
	 */
	const onListKeyDown = (event: KeyboardEvent<HTMLElement>) => {
		const tabs = Array.from(
			event.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]'),
		);
		const current = tabs.indexOf(document.activeElement as HTMLElement);
		// Alt+Shift+Left or Right moves the focused tab one place: the keyboard
		// way to reorder.
		if (
			onMove &&
			event.altKey &&
			event.shiftKey &&
			(event.key === "ArrowLeft" || event.key === "ArrowRight")
		) {
			const moving = opened[current];
			const neighbour = opened[current + (event.key === "ArrowLeft" ? -1 : 1)];
			if (!moving || !neighbour) return;
			event.preventDefault();
			event.stopPropagation();
			onMove(canvasDocKey(moving), canvasDocKey(neighbour));
			return;
		}
		if (event.key !== "Delete") return;
		const closing = current >= 0 ? opened[current] : undefined;
		if (!closing) return;
		event.preventDefault();
		(tabs[current + 1] ?? tabs[current - 1])?.focus();
		onClose(canvasDocKey(closing));
	};
	if (opened.length === 0) return null;
	return (
		<Tabs
			ref={stripRef}
			value={selectedKey}
			onValueChange={(key) => {
				const doc = opened.find((candidate) => canvasDocKey(candidate) === key);
				if (doc && key !== selectedKey) onSelect(doc);
			}}
			data-focus-ring="inset"
			data-single={
				(opened.length === 1 && !renamingKey && !rename?.newEditorId) ||
				undefined
			}
			className="canvas-workpiece-tabs data-[orientation=horizontal]:flex-row"
		>
			<TabsList
				aria-label={germanCopy("Open tabs", "Offene Tabs")}
				variant="filter"
				activateOnFocus
				onKeyDown={onListKeyDown}
				className="min-h-full"
			>
				{opened.map((doc, index) => {
					const key = canvasDocKey(doc);
					const tabId = canvasWorkpieceTabId(doc);
					const renameItem = rename?.itemFor(doc);
					// Wait for the output binding so auto-rename edits the file title.
					const renamingNewEditor =
						doc.type === "gadget" &&
						doc.id === rename?.newEditorId &&
						key === selectedKey &&
						Boolean(renameItem?.outputId);
					const renaming =
						renameItem && (renamingKey === key || renamingNewEditor);
					const mediaKind =
						doc.type === "output" ? mediaFiles?.get(doc.id) : undefined;
					const MediaIcon = mediaKind && WORKSPACE_MEDIA_TYPES[mediaKind].icon;
					const output =
						doc.type === "gadget"
							? outputs.find(
									(candidate) => outputEditors.get(candidate.id) === doc.id,
								)
							: outputs.find((candidate) => candidate.id === doc.id);
					const gadgetId =
						doc.type === "gadget"
							? doc.id
							: doc.type === "output"
								? doc.linkedGadgetId
								: undefined;
					const gadget = gadgets.find((candidate) => candidate.id === gadgetId);
					const title =
						doc.type === "repository"
							? repositoryTitles?.get(doc.id) || "Repository"
							: (gadget?.name ?? output?.title);
					const kind =
						output?.kind ?? (doc.type === "gadget" ? "gadget" : null);
					const kindLabel =
						kind === "gadget"
							? "App"
							: doc.type === "repository"
								? "Repository"
								: outputWorkshopKindLabel(mediaKind ?? output?.kind);
					const closeLabel = germanCopy(
						`Close ${kindLabel.toLowerCase()} tab`,
						"Tab schließen",
					);
					const tabPosition = germanCopy(
						`tab ${index + 1}`,
						`Tab ${index + 1}`,
					);
					const accessibleName =
						doc.type === "repository"
							? `${title} (${tabPosition})`
							: `${title ?? germanCopy("Untitled", "Ohne Titel")} (${kindLabel}, ${tabPosition})`;
					const selected = key === selectedKey;
					// An output shown inside a gadget answers to the gadget's key too.
					const inFile = [
						key,
						doc.type === "output" && doc.linkedGadgetId
							? `gadget:${doc.linkedGadgetId}`
							: null,
					].flatMap((docKey) => (docKey ? (inFiles.get(docKey) ?? []) : []));
					return (
						<ContextMenu
							key={key}
							onOpenChangeComplete={(open) => {
								if (!open && menuRenameKey.current === key) {
									menuRenameKey.current = null;
									// The menu restores focus to its trigger as it unmounts.
									requestAnimationFrame(() => setRenamingKey(key));
								}
							}}
						>
							<ContextMenuTrigger
								className="canvas-workpiece-tab"
								data-selected={selected || undefined}
								data-drop-target={dropKey === key || undefined}
								draggable={onMove && !renaming ? true : undefined}
								onMouseDown={(event) => {
									if (event.button === 1) event.preventDefault();
								}}
								onAuxClick={(event) => {
									if (event.button !== 1) return;
									event.preventDefault();
									event.stopPropagation();
									onClose(key);
								}}
								onDragStart={(event) => {
									if (renaming) {
										event.preventDefault();
										return;
									}
									dragging.current = key;
									event.dataTransfer.effectAllowed = "move";
									event.dataTransfer.setData("text/plain", key);
								}}
								onDragOver={(event) => {
									if (!dragging.current || dragging.current === key) return;
									event.preventDefault();
									event.dataTransfer.dropEffect = "move";
									setDropKey(key);
								}}
								onDragLeave={() =>
									setDropKey((current) => (current === key ? null : current))
								}
								onDrop={(event) => {
									event.preventDefault();
									const from = dragging.current;
									dragging.current = null;
									setDropKey(null);
									if (from && from !== key) onMove?.(from, key);
								}}
								onDragEnd={() => {
									dragging.current = null;
									setDropKey(null);
								}}
							>
								<WithTooltip
									label={
										<span className="flex items-center gap-2">
											{`${title ?? germanCopy("Untitled", "Ohne Titel")} (${kindLabel})`}
											{index < 9 && (
												<Kbd>{workspaceShortcutLabel(String(index + 1))}</Kbd>
											)}
										</span>
									}
								>
									<TabsTrigger
										aria-label={accessibleName}
										aria-controls={CANVAS_WORKPIECE_PANEL_ID}
										id={tabId}
										className={`min-w-0 justify-start gap-1.5 px-2${renaming ? "" : " flex-1"}`}
										onClick={() => {
											// Re-tapping the open tab returns to it from the
											// library or Work pane; the primitive only reports
											// value changes, so the shell hears this case here.
											if (selected) onSelect(doc);
										}}
										onKeyDown={(event) => {
											if (
												event.key !== "ContextMenu" &&
												!(event.shiftKey && event.key === "F10")
											)
												return;
											event.preventDefault();
											const tab = event.currentTarget;
											const { left, bottom } = tab.getBoundingClientRect();
											tab.dispatchEvent(
												new MouseEvent("contextmenu", {
													bubbles: true,
													cancelable: true,
													clientX: left,
													clientY: bottom,
													button: 2,
												}),
											);
										}}
										value={key}
									>
										{MediaIcon ? (
											<MediaIcon
												aria-hidden
												className="shrink-0"
												data-tab-kind={mediaKind}
												size={13}
											/>
										) : (
											<TabKindIcon kind={kind} />
										)}
										{!renaming && (
											<span
												className="truncate"
												onDoubleClick={
													renameItem ? () => setRenamingKey(key) : undefined
												}
											>
												{title ?? germanCopy("Untitled", "Ohne Titel")}
											</span>
										)}
										<FilePresenceAvatars
											avatarClassName="size-3.5"
											className="canvas-workpiece-tab-presence"
											participants={inFile}
										/>
									</TabsTrigger>
								</WithTooltip>
								{rename && renaming && (
									<WorkspaceItemRenameInput
										workspaceId={rename.workspaceId}
										item={renameItem}
										onFinish={(restoreFocus) => {
											setRenamingKey(null);
											if (renamingNewEditor)
												rename.onNewEditorRenameFinished?.();
											if (restoreFocus) document.getElementById(tabId)?.focus();
										}}
									/>
								)}
								<WithTooltip
									label={
										selected ? (
											<span className="flex items-center gap-2">
												{closeLabel} <Kbd>{workspaceShortcutLabel("W")}</Kbd>
											</span>
										) : (
											closeLabel
										)
									}
								>
									<Button
										aria-label={germanCopy(
											`Close ${accessibleName}`,
											`${accessibleName} schließen`,
										)}
										className="shrink-0"
										onClick={() => onClose(key)}
										size="icon-sm"
										tabIndex={-1}
										variant="ghost"
									>
										<X size={12} />
									</Button>
								</WithTooltip>
							</ContextMenuTrigger>
							<ContextMenuContent>
								{renameItem && (
									<ContextMenuItem
										onClick={() => {
											menuRenameKey.current = key;
										}}
									>
										{germanCopy("Rename", "Umbenennen")}
									</ContextMenuItem>
								)}
								<ContextMenuItem onClick={() => onClose(key)}>
									{germanCopy("Close", "Schließen")}
								</ContextMenuItem>
								{onCloseOthers && (
									<ContextMenuItem
										disabled={opened.length < 2}
										onClick={() => onCloseOthers(key)}
									>
										{germanCopy("Close other tabs", "Andere Tabs schließen")}
									</ContextMenuItem>
								)}
								{onCloseRight && (
									<ContextMenuItem
										disabled={index === opened.length - 1}
										onClick={() => onCloseRight(key)}
									>
										{germanCopy("Close to the right", "Tabs rechts schließen")}
									</ContextMenuItem>
								)}
								{onCloseAll && (
									<ContextMenuItem onClick={onCloseAll}>
										{germanCopy("Close all", "Alle schließen")}
									</ContextMenuItem>
								)}
								{onMove && opened.length > 1 && (
									<>
										<ContextMenuSeparator />
										<ContextMenuItem
											disabled={opened[0] === doc}
											onClick={() => onMove(key, canvasDocKey(opened[0]!))}
										>
											{germanCopy(
												"Move to the start",
												"An den Anfang verschieben",
											)}
										</ContextMenuItem>
										<ContextMenuItem
											disabled={opened[opened.length - 1] === doc}
											onClick={() =>
												onMove(key, canvasDocKey(opened[opened.length - 1]!))
											}
										>
											{germanCopy("Move to the end", "Ans Ende verschieben")}
										</ContextMenuItem>
									</>
								)}
							</ContextMenuContent>
						</ContextMenu>
					);
				})}
			</TabsList>
		</Tabs>
	);
}

function TabKindIcon({ kind }: { kind: string | null }) {
	const Icon =
		kind === "gadget"
			? SquaresFour
			: kind === "document"
				? FileText
				: kind === "sheet"
					? TableIcon
					: kind === "presentation"
						? PresentationChart
						: kind === "video"
							? MonitorPlay
							: null;
	return Icon ? (
		<Icon aria-hidden className="shrink-0" data-tab-kind={kind} size={13} />
	) : null;
}
