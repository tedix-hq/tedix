import { ListSkeleton } from "@/components/list-skeleton";
import { FileUnreadDot } from "@/components/unread-badge";
import { NewResourceMenu } from "./create-document-dialog";
import { useWorkspaceFileUploads } from "./workspace-file-upload";
import { OS_COPY } from "@/shared/os-copy";
import "./workspace-outputs-panel.css";
import {
	Books,
	FileText,
	Kanban,
	PushPin,
	Robot,
	PresentationChart,
	SquaresFour,
	Table as TableIcon,
	Tray,
} from "@phosphor-icons/react";
import type { OsGadget } from "@tedix/api-contract/schemas/os-gadgets";
import type {
	OsOutput,
	OsOutputKind,
} from "@tedix/api-contract/schemas/os-output-content";
import {
	type CSSProperties,
	type DragEvent as ReactDragEvent,
	type MouseEvent,
	type ReactElement,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { toast } from "@/components/kumo/toast";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import {
	isWorkspaceFileMediaKind,
	type WorkspaceUploadKind,
} from "@tedix/api-contract/schemas/workspace-files";
import {
	outputWorkshopKindLabel,
	WORKSPACE_UPLOAD_TYPES,
} from "@/components/output-workshop";
import { MoveOutputDialog } from "@/components/output-move-dialog";
import {
	MoveToFolderDialog,
	patchWorkspaceOutputs,
} from "@/components/output-folder-dialog";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { osApi } from "@/lib/api";
import { fileActionRefusal } from "@/lib/file-action-refusal";
import { osQueryKeys } from "@/lib/os-query-options";
import { WorkspaceFolderRow } from "@/components/workspace-folder-menu";
import { WorkspaceItemMenu } from "@/components/workspace-item-menu";
import type { CollabParticipant } from "@/collab/presence";
import {
	FilePresenceAvatars,
	presenceByDocKey,
} from "@/components/canvas-presence";
import { canvasDocKey, type CanvasDocSelection } from "@/lib/canvas-search";
import { relativeTime } from "@/lib/time";
import {
	type WorkspaceArchiveTarget,
	useArchiveWorkspaceItems,
} from "@/lib/workspace-item-archive";

/**
 * The workspace's Files rail: a narrow column on the right edge of the
 * workbench that lists the workspace's apps and files and opens any of them,
 * or the Overview, Work and Agents, in the side panel beside the chat. It
 * folds down to an icon rail when the panel needs the room; the top bar's
 * Files toggle drives the fold. A phone shows it full width as its Files tab.
 *
 * The list queries, open tab and URL writes stay in
 * canvas-page.tsx, which owns the workbench.
 */

const WORKSPACE_OUTPUTS_PANEL_KEY = "tedix-os:workspace-outputs-panel";
/**
 * Below this viewport width an expanded panel would leave the stage too
 * narrow, so a person who never chose starts with the rail.
 */
export const WORKSPACE_OUTPUTS_PANEL_ROOMY_MIN = 1200;

const WORKSPACE_OUTPUTS_EMPTY_COPY =
	"Apps and files made in this workspace will show up here.";

export function restoreWorkspaceOutputsPanelExpanded(
	storage: Pick<Storage, "getItem"> | null,
	viewportWidth: number,
): boolean {
	try {
		const stored = storage?.getItem(WORKSPACE_OUTPUTS_PANEL_KEY);
		if (stored === "expanded") return true;
		if (stored === "collapsed") return false;
	} catch {
		// Storage can be unavailable (private mode, blocked site data).
	}
	return viewportWidth >= WORKSPACE_OUTPUTS_PANEL_ROOMY_MIN;
}

export function persistWorkspaceOutputsPanelExpanded(
	storage: Pick<Storage, "setItem"> | null,
	expanded: boolean,
) {
	try {
		storage?.setItem(
			WORKSPACE_OUTPUTS_PANEL_KEY,
			expanded ? "expanded" : "collapsed",
		);
	} catch {
		// Remembering the panel is a convenience; the panel still works.
	}
}

export type WorkspaceOutputsPanelItem = {
	doc: CanvasDocSelection;
	key: string;
	title: string;
	kind: OsOutputKind | WorkspaceUploadKind | "app";
	mediaEditorId?: string;
	kindLabel: string;
	updatedAt: string;
	outputId?: string;
	/** Files only: set while the file is pinned; pinned files lead their group. */
	pinnedAt?: string | null;
	/** Files only: the folder path holding the file; null or absent is the root. */
	folderPath?: string | null;
};

export type WorkspaceOutputsFolder = {
	path: string;
	/** Files in this folder and every subfolder. */
	count: number;
	items: WorkspaceOutputsPanelItem[];
	folders: WorkspaceOutputsFolder[];
};

/**
 * The Files tree. A path such as `Checks/CSV` also yields its parent
 * `Checks`, even when no file sits directly in it. Files keep the order they
 * arrive in (pinned first, then newest); folders sort by name.
 */
function workspaceOutputsTree(items: readonly WorkspaceOutputsPanelItem[]): {
	items: WorkspaceOutputsPanelItem[];
	folders: WorkspaceOutputsFolder[];
} {
	const root = {
		items: [] as WorkspaceOutputsPanelItem[],
		folders: [] as WorkspaceOutputsFolder[],
	};
	const byPath = new Map<string, WorkspaceOutputsFolder>();
	const folderFor = (path: string): WorkspaceOutputsFolder => {
		const existing = byPath.get(path);
		if (existing) return existing;
		const folder: WorkspaceOutputsFolder = {
			path,
			count: 0,
			items: [],
			folders: [],
		};
		byPath.set(path, folder);
		const cut = path.lastIndexOf("/");
		(cut < 0 ? root.folders : folderFor(path.slice(0, cut)).folders).push(
			folder,
		);
		return folder;
	};
	for (const item of items) {
		if (!item.folderPath) {
			root.items.push(item);
			continue;
		}
		folderFor(item.folderPath).items.push(item);
		for (let path = item.folderPath; ;) {
			byPath.get(path)!.count += 1;
			const cut = path.lastIndexOf("/");
			if (cut < 0) break;
			path = path.slice(0, cut);
		}
	}
	const sortFolders = (folders: WorkspaceOutputsFolder[]) => {
		folders.sort((a, b) => a.path.localeCompare(b.path));
		for (const folder of folders) sortFolders(folder.folders);
	};
	sortFolders(root.folders);
	return root;
}

/** Files a person can see and range-select: none inside a closed folder. */
function visibleWorkspaceOutputs(
	tree: ReturnType<typeof workspaceOutputsTree>,
	collapsed: ReadonlySet<string>,
): WorkspaceOutputsPanelItem[] {
	const walk = (folder: WorkspaceOutputsFolder): WorkspaceOutputsPanelItem[] =>
		collapsed.has(folder.path)
			? []
			: [...folder.items, ...folder.folders.flatMap(walk)];
	return [...tree.items, ...tree.folders.flatMap(walk)];
}

const collapsedFoldersKey = (workspaceId: string) =>
	`tedix-os:workspace-folders-collapsed:${workspaceId}`;

function restoreCollapsedFolders(
	storage: Pick<Storage, "getItem"> | null,
	workspaceId: string,
): Set<string> {
	try {
		const stored = JSON.parse(
			storage?.getItem(collapsedFoldersKey(workspaceId)) ?? "[]",
		);
		if (Array.isArray(stored))
			return new Set(stored.filter((path) => typeof path === "string"));
	} catch {
		// Storage can be unavailable or hold an old value; start with all open.
	}
	return new Set();
}

function persistCollapsedFolders(
	storage: Pick<Storage, "setItem"> | null,
	workspaceId: string,
	collapsed: ReadonlySet<string>,
) {
	try {
		storage?.setItem(
			collapsedFoldersKey(workspaceId),
			JSON.stringify([...collapsed]),
		);
	} catch {
		// Remembering closed folders is a convenience; the tree still works.
	}
}

function browserStorage(): Storage | null {
	try {
		return typeof localStorage === "undefined" ? null : localStorage;
	} catch {
		return null;
	}
}

/**
 * A bound file and its editor appear once. Other apps lead the active files;
 * archived outputs stay in the Resources library.
 */
export function workspaceOutputsPanelItems(
	outputs: readonly Pick<
		OsOutput,
		"id" | "title" | "kind" | "status" | "updatedAt" | "pinnedAt" | "folderPath"
	>[],
	gadgets: readonly Pick<OsGadget, "id" | "name" | "updatedAt">[],
	editors: ReadonlyMap<string, string> = new Map(),
	uploads: ReadonlyMap<string, WorkspaceUploadKind> = new Map(),
): WorkspaceOutputsPanelItem[] {
	const byNewest = <T extends { updatedAt: string }>(a: T, b: T) =>
		Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
	const boundGadgets = new Set(
		outputs
			.filter((output) => output.status === "active")
			.map((output) => editors.get(output.id))
			.filter(Boolean),
	);
	const apps = [...gadgets]
		.filter((gadget) => !boundGadgets.has(gadget.id))
		.sort(byNewest)
		.map((gadget): WorkspaceOutputsPanelItem => ({
			doc: { type: "gadget", id: gadget.id },
			key: `gadget:${gadget.id}`,
			title: gadget.name,
			kind: "app",
			kindLabel: "App",
			updatedAt: gadget.updatedAt,
		}));
	const files = outputs
		.filter((output) => output.status === "active")
		.sort(
			(a, b) =>
				Number(b.pinnedAt != null) - Number(a.pinnedAt != null) ||
				byNewest(a, b),
		)
		.map((output): WorkspaceOutputsPanelItem => {
			const uploadKind = uploads.get(output.id);
			const opensInMediaViewer = isWorkspaceFileMediaKind(uploadKind);
			const editorId = editors.get(output.id);
			return {
				doc:
					editorId && !opensInMediaViewer
						? { type: "gadget", id: editorId }
						: { type: "output", id: output.id },
				key: `output:${output.id}`,
				outputId: output.id,
				pinnedAt: output.pinnedAt,
				folderPath: output.folderPath,
				title: output.title,
				kind: uploadKind ?? output.kind,
				mediaEditorId: opensInMediaViewer ? editorId : undefined,
				kindLabel: uploadKind
					? WORKSPACE_UPLOAD_TYPES[uploadKind].label
					: editorId && output.kind === "document"
						? "Doc"
						: outputWorkshopKindLabel(output.kind),
				updatedAt: output.updatedAt,
			};
		});
	return [...apps, ...files];
}

function isWorkspaceOutputsItemSelected(
	item: WorkspaceOutputsPanelItem,
	selectedDoc: CanvasDocSelection | null,
): boolean {
	if (!selectedDoc) return false;
	if (item.doc.type === "gadget") {
		if (selectedDoc.type === "output" && item.outputId === selectedDoc.id)
			return true;
		return selectedDoc.type === "gadget"
			? selectedDoc.id === item.doc.id
			: selectedDoc.linkedGadgetId === item.doc.id;
	}
	if (item.mediaEditorId) {
		if (selectedDoc.type === "gadget")
			return selectedDoc.id === item.mediaEditorId;
		if (selectedDoc.linkedGadgetId === item.mediaEditorId)
			return selectedDoc.id === item.outputId;
	}
	// An app's linked output belongs to the app row, not this one.
	return (
		selectedDoc.type === "output" &&
		selectedDoc.id === item.doc.id &&
		!selectedDoc.linkedGadgetId
	);
}

function OutputKindIcon({
	kind,
	selected,
}: {
	kind: WorkspaceOutputsPanelItem["kind"];
	selected: boolean;
}) {
	const Icon =
		kind === "app"
			? SquaresFour
			: kind === "document"
				? FileText
				: kind === "sheet"
					? TableIcon
					: kind === "presentation"
						? PresentationChart
						: WORKSPACE_UPLOAD_TYPES[kind].icon;
	return (
		<Icon
			aria-hidden
			className="workspace-outputs-icon"
			data-output-kind={kind}
			size={16}
			weight={selected ? "fill" : "regular"}
		/>
	);
}

/** A row that names itself in a tooltip only when the rail hides its label. */
function RailTooltip({
	label,
	railed,
	children,
}: {
	label: string;
	railed: boolean;
	children: ReactElement;
}) {
	if (!railed) return children;
	return (
		<Tooltip>
			<TooltipTrigger render={children} />
			<TooltipContent side="left" sideOffset={8}>
				{label}
			</TooltipContent>
		</Tooltip>
	);
}

type WorkspaceOutputsListProps = {
	items: readonly WorkspaceOutputsPanelItem[];
	loading: boolean;
	error: boolean;
	/** Loads the list again after it failed. */
	onRetry?: () => void;
	retrying?: boolean;
	selectedDoc: CanvasDocSelection | null;
	/** Who is in the workspace; a row shows the people inside its file. */
	participants?: readonly CollabParticipant[];
	onSelect: (doc: CanvasDocSelection) => void;
	onOpenInBackground?: (doc: CanvasDocSelection) => void;
	onOpenAppDraft?: (gadgetId: string) => void;
	/** Opens the whole library (search, sources, schedules) in the canvas. */
	onBrowseLibrary: () => void;
	/** Opens the workspace's work items in the canvas. */
	onOpenWork: () => void;
	/** Opens the workspace's agents and their runs in the canvas. */
	onOpenAgents: () => void;
	/** Which of the canvas views above is showing, if any. */
	canvasView?: "library" | "work" | "agents" | null;
	/** The icon-only rail: labels hide and each row names itself in a tooltip. */
	railed?: boolean;
	now?: Date;
	/** With a workspace, each row offers Open, Rename and Archive. */
	workspaceId?: string;
	canRename?: boolean;
	onMoved?: (items: WorkspaceOutputsPanelItem[]) => void;
	emptyActions?: ReactElement;
	/** Bumped by the header's New > Folder… to start a folder for the selection. */
	newFolderRequest?: number;
};

/** A footer row: an icon and a label, named in a tooltip when railed. */
function FooterRow({
	label,
	icon,
	railed,
	current,
	onClick,
	...rest
}: {
	label: string;
	icon: ReactElement;
	railed: boolean;
	current?: boolean;
	onClick: () => void;
	[key: `data-${string}`]: string;
}) {
	return (
		<RailTooltip label={label} railed={railed}>
			<Button
				aria-current={current || undefined}
				aria-label={railed ? label : undefined}
				className="workspace-outputs-row"
				data-selected={current || undefined}
				multiline
				onClick={onClick}
				size="sm"
				variant="ghost"
				{...rest}
			>
				{icon}
				<span className="workspace-outputs-label">
					<span className="workspace-outputs-title">{label}</span>
				</span>
			</Button>
		</RailTooltip>
	);
}

/** The list itself. */
export function WorkspaceOutputsList({
	items,
	loading,
	error,
	onRetry,
	retrying,
	selectedDoc,
	participants,
	onSelect,
	onOpenInBackground,
	onOpenAppDraft,
	onBrowseLibrary,
	onOpenWork,
	onOpenAgents,
	canvasView = null,
	railed = false,
	now,
	workspaceId,
	canRename,
	onMoved,
	emptyActions,
	newFolderRequest = 0,
}: WorkspaceOutputsListProps) {
	const [selection, setSelection] = useState<ReadonlySet<string>>(new Set());
	const inFiles = useMemo(
		() => presenceByDocKey(participants ?? []),
		[participants],
	);
	const anchor = useRef<string | null>(null);
	const [filesToMove, setFilesToMove] = useState<
		WorkspaceOutputsPanelItem[] | null
	>(null);
	const [filesToFolder, setFilesToFolder] = useState<{
		items: WorkspaceOutputsPanelItem[];
		initialTarget?: string;
	} | null>(null);
	const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() =>
		workspaceId
			? restoreCollapsedFolders(browserStorage(), workspaceId)
			: new Set(),
	);
	const setFolderOpen = (path: string, open: boolean) =>
		setCollapsed((current) => {
			const next = new Set(current);
			if (open) next.delete(path);
			else next.add(path);
			if (workspaceId)
				persistCollapsedFolders(browserStorage(), workspaceId, next);
			return next;
		});
	// The rail is too narrow for folders; the icon list stays flat.
	const tree = useMemo(
		() =>
			railed ? { items: [...items], folders: [] } : workspaceOutputsTree(items),
		[items, railed],
	);
	const orderedItems = useMemo(
		() => visibleWorkspaceOutputs(tree, collapsed),
		[tree, collapsed],
	);
	const folders = useMemo(() => {
		const walk = (folder: WorkspaceOutputsFolder): string[] => [
			folder.path,
			...folder.folders.flatMap(walk),
		];
		return tree.folders.flatMap(walk);
	}, [tree]);
	const selectedItems = items.filter((item) => selection.has(item.key));
	const hasSelection = selectedItems.length > 0;
	const openRow = (item: WorkspaceOutputsPanelItem) => {
		setSelection(new Set());
		anchor.current = item.key;
		onSelect(item.doc);
	};
	useEffect(() => {
		if (!hasSelection) return;
		const escape = (event: KeyboardEvent) => {
			if (
				event.key !== "Escape" ||
				event.defaultPrevented ||
				(event.target instanceof HTMLElement &&
					(event.target.isContentEditable ||
						event.target.closest(
							"input, textarea, select, [role=dialog], [role=alertdialog], [role=menu], .cm-editor",
						)))
			)
				return;
			event.preventDefault();
			anchor.current = null;
			setSelection(new Set());
		};
		document.addEventListener("keydown", escape);
		return () => document.removeEventListener("keydown", escape);
	}, [hasSelection]);
	const removeFromSelection = (keys: string[]) => {
		setSelection(
			(current) => new Set([...current].filter((key) => !keys.includes(key))),
		);
		if (anchor.current && keys.includes(anchor.current)) anchor.current = null;
	};
	const archive = useArchiveWorkspaceItems((archived) =>
		removeFromSelection(
			archived.map((item) =>
				item.outputId ? `output:${item.outputId}` : `gadget:${item.gadgetId}`,
			),
		),
	);
	const clickRow = (event: MouseEvent, item: WorkspaceOutputsPanelItem) => {
		if (event.metaKey || event.ctrlKey) {
			event.preventDefault();
			if (!workspaceId || railed) return;
			anchor.current = item.key;
			setSelection((current) => {
				const next = new Set(
					orderedItems
						.filter((row) => current.has(row.key))
						.map((row) => row.key),
				);
				if (!next.delete(item.key)) next.add(item.key);
				return next;
			});
			return;
		}
		if (event.shiftKey) {
			event.preventDefault();
			if (!workspaceId || railed) return;
			const end = orderedItems.indexOf(item);
			const start = orderedItems.findIndex((row) => row.key === anchor.current);
			const base =
				start >= 0
					? start
					: orderedItems.findIndex((row) =>
							isWorkspaceOutputsItemSelected(row, selectedDoc),
						);
			const from = base >= 0 ? base : end;
			anchor.current = orderedItems[from]!.key;
			setSelection(
				new Set(
					orderedItems
						.slice(Math.min(from, end), Math.max(from, end) + 1)
						.map((row) => row.key),
				),
			);
			return;
		}
		openRow(item);
	};
	const bulkActions = {
		count: selectedItems.length,
		archive: () => {
			if (archive.isPending || !workspaceId) return;
			archive.mutate(
				selectedItems.map((item): WorkspaceArchiveTarget => ({
					workspaceId,
					title: item.title,
					...(item.outputId
						? {
								outputId: item.outputId,
								gadgetId:
									item.doc.type === "gadget" ? item.doc.id : item.mediaEditorId,
							}
						: { gadgetId: item.doc.id }),
				})),
			);
		},
		move: selectedItems.every((item) => item.outputId)
			? () => setFilesToMove(selectedItems)
			: undefined,
		moveFolder: selectedItems.every((item) => item.outputId)
			? () => setFilesToFolder({ items: selectedItems })
			: undefined,
	};
	// Folders exist through the files in them, so New > Folder… starts one
	// for the selected files, or says how to choose them.
	const handledFolderRequest = useRef(newFolderRequest);
	useEffect(() => {
		if (newFolderRequest === handledFolderRequest.current) return;
		handledFolderRequest.current = newFolderRequest;
		const files = selectedItems.filter((item) => item.outputId);
		if (files.length)
			setFilesToFolder({ items: files, initialTarget: "__new__" });
		else
			toast.message("Choose the files for the new folder", {
				description:
					"Select files with ⌘-click or Shift-click, then choose New › Folder… again. Or use Move to folder… on any file.",
			});
	}, [newFolderRequest, selectedItems]);
	const queryClient = useQueryClient();
	const [dragging, setDragging] = useState<readonly string[] | null>(null);
	// "" is the workspace root; null means nothing is hovered.
	const [dropTarget, setDropTarget] = useState<string | null>(null);
	const moveByDrop = useMutation({
		mutationFn: async ({
			files,
			path,
		}: {
			files: WorkspaceOutputsPanelItem[];
			path: string | null;
		}) =>
			Promise.allSettled(
				files.map((file) =>
					osApi.osWorkspaces.outputs.setFolder({
						outputId: file.outputId!,
						folderPath: path,
					}),
				),
			),
		onMutate: ({ files, path }) => {
			const ids = new Set(files.map((file) => file.outputId));
			return patchWorkspaceOutputs(queryClient, workspaceId!, (row) =>
				ids.has(row.id) ? { ...row, folderPath: path } : row,
			);
		},
		onSettled: () =>
			queryClient.invalidateQueries({ queryKey: osQueryKeys.outputs() }),
		onSuccess: (results, { files, path }, undo) => {
			const refusal = results.find((result) => result.status === "rejected");
			const moved = files.filter(
				(_, index) => results[index]?.status === "fulfilled",
			);
			if (refusal) {
				undo?.();
				toast.error(
					moved.length
						? `Moved ${moved.length} of ${files.length} files`
						: "Could not move the dragged files",
					{ description: fileActionRefusal(refusal.reason, "move files") },
				);
			} else {
				toast.message(
					`Moved ${files.length === 1 ? `“${files[0]!.title}”` : `${files.length} files`} to ${path ? `“${path}”` : "the workspace root"}`,
				);
			}
			if (moved.length) {
				removeFromSelection(moved.map((file) => file.key));
				onMoved?.(moved);
			}
		},
		onError: (_error, _vars, undo) => undo?.(),
	});
	const dragFiles = (): WorkspaceOutputsPanelItem[] =>
		items.filter((item) => item.outputId && dragging?.includes(item.key));
	// Dropping on a folder (or the root) moves the dragged files there.
	const dropOn = (path: string | null) => ({
		onDragOver: (event: ReactDragEvent) => {
			if (!dragging) return;
			event.preventDefault();
			event.stopPropagation();
			event.dataTransfer.dropEffect = "move";
			if (dropTarget !== (path ?? "")) setDropTarget(path ?? "");
		},
		onDragLeave: (event: ReactDragEvent) => {
			if (event.currentTarget.contains(event.relatedTarget as Node | null))
				return;
			setDropTarget((target) => (target === (path ?? "") ? null : target));
		},
		onDrop: (event: ReactDragEvent) => {
			if (!dragging) return;
			event.preventDefault();
			event.stopPropagation();
			const files = dragFiles().filter(
				(file) => (file.folderPath ?? null) !== path,
			);
			setDragging(null);
			setDropTarget(null);
			if (files.length) moveByDrop.mutate({ files, path });
		},
	});
	const renderItem = (item: WorkspaceOutputsPanelItem, depth: number) => {
		const selected = isWorkspaceOutputsItemSelected(item, selectedDoc);
		const checked = !railed && selection.has(item.key);
		const updated = relativeTime(item.updatedAt, now);
		// A bound file answers to its editor's key too: whoever is in the
		// editor, the media player, or the raw file is in this file.
		const inFile = [
			canvasDocKey(item.doc),
			item.outputId ? `output:${item.outputId}` : null,
			item.mediaEditorId ? `gadget:${item.mediaEditorId}` : null,
		].flatMap((key) => (key ? (inFiles.get(key) ?? []) : []));
		const row = (
			<RailTooltip label={`${item.title} · ${item.kindLabel}`} railed={railed}>
				<Button
					aria-current={selected || undefined}
					aria-pressed={workspaceId && !railed ? checked : undefined}
					aria-label={railed ? item.title : undefined}
					className="workspace-outputs-row"
					data-selected={selected || undefined}
					multiline
					onClick={(event) => clickRow(event, item)}
					onMouseDown={(event) => {
						if (event.button === 1) event.preventDefault();
					}}
					onAuxClick={(event) => {
						if (event.button !== 1) return;
						event.preventDefault();
						onOpenInBackground?.(item.doc);
					}}
					size="sm"
					variant="ghost"
				>
					<OutputKindIcon kind={item.kind} selected={selected || checked} />
					<span className="workspace-outputs-label">
						<span className="workspace-outputs-title">
							{item.pinnedAt ? (
								<PushPin
									aria-label="Pinned"
									className="workspace-outputs-pin"
									size={12}
									weight="fill"
								/>
							) : null}
							{item.title}
						</span>
						<span className="workspace-outputs-meta">
							{item.kindLabel}
							{updated ? ` · ${updated}` : ""}
						</span>
					</span>
					<FilePresenceAvatars
						className="workspace-outputs-presence"
						participants={inFile}
					/>
					<FileUnreadDot outputId={item.outputId} />
				</Button>
			</RailTooltip>
		);
		const gadgetId =
			item.doc.type === "gadget" && !item.outputId ? item.doc.id : undefined;
		return (
			<li
				key={item.key}
				style={{ "--workspace-outputs-depth": depth } as CSSProperties}
				draggable={Boolean(workspaceId && !railed && item.outputId)}
				onDragStart={(event) => {
					const keys =
						checked && selectedItems.every((row) => row.outputId)
							? selectedItems.map((row) => row.key)
							: [item.key];
					event.dataTransfer.effectAllowed = "move";
					event.dataTransfer.setData("application/x-tedix-output", item.key);
					setDragging(keys);
				}}
				onDragEnd={() => {
					setDragging(null);
					setDropTarget(null);
				}}
			>
				{workspaceId && !railed && (item.outputId || gadgetId) ? (
					<WorkspaceItemMenu
						workspaceId={workspaceId}
						canRename={canRename}
						item={{
							title: item.title,
							kindLabel: item.kindLabel,
							outputId: item.outputId,
							gadgetId,
							editorGadgetId:
								item.doc.type === "gadget" ? item.doc.id : item.mediaEditorId,
							pinned: item.pinnedAt != null,
							folderPath: item.folderPath ?? null,
						}}
						folders={folders}
						bulkActions={checked ? bulkActions : undefined}
						onOpen={() => openRow(item)}
						onDraftCreated={onOpenAppDraft}
						onMoved={() => onMoved?.([item])}
					>
						{row}
					</WorkspaceItemMenu>
				) : (
					row
				)}
			</li>
		);
	};
	const renderFolder = (
		folder: WorkspaceOutputsFolder,
		depth: number,
	): ReactElement => (
		<li key={`folder:${folder.path}`} aria-label={`Folder ${folder.path}`}>
			<WorkspaceFolderRow
				workspaceId={workspaceId!}
				path={folder.path}
				count={folder.count}
				depth={depth}
				open={!collapsed.has(folder.path)}
				onOpenChange={(open) => setFolderOpen(folder.path, open)}
				dropProps={dropOn(folder.path) as never}
				dropActive={dropTarget === folder.path}
			>
				<ul className="workspace-outputs-list" role="group">
					{folder.items.map((item) => renderItem(item, depth + 1))}
					{folder.folders.map((child) => renderFolder(child, depth + 1))}
				</ul>
			</WorkspaceFolderRow>
		</li>
	);
	return (
		<div className="workspace-outputs-body">
			{loading ? (
				<div className="workspace-outputs-skeleton" aria-hidden>
					<ListSkeleton rows={3} rowClassName="h-7" />
				</div>
			) : error ? (
				<LoadError
					className="workspace-outputs-empty"
					title="Files are unavailable"
					onRetry={onRetry}
					retrying={retrying}
				/>
			) : items.length === 0 ? (
				<Empty
					appearance="quiet"
					className="workspace-outputs-empty"
					data-workspace-outputs-empty=""
					description={WORKSPACE_OUTPUTS_EMPTY_COPY}
					icon={<Tray aria-hidden size={20} />}
					title="Nothing here yet"
					contents={emptyActions}
				/>
			) : (
				<ul
					className="workspace-outputs-list"
					aria-label="Files"
					data-drop-active={dropTarget === "" || undefined}
					{...(workspaceId && !railed ? (dropOn(null) as never) : {})}
				>
					{tree.items.map((item) => renderItem(item, 0))}
					{workspaceId && tree.folders.map((folder) => renderFolder(folder, 0))}
				</ul>
			)}
			{workspaceId && filesToMove && (
				<MoveOutputDialog
					files={filesToMove.flatMap((item) =>
						item.outputId
							? [{ outputId: item.outputId, title: item.title }]
							: [],
					)}
					workspaceId={workspaceId}
					onClose={() => setFilesToMove(null)}
					onMoved={(files) => {
						const moved = filesToMove.filter((item) =>
							files.some((file) => file.outputId === item.outputId),
						);
						removeFromSelection(moved.map((item) => item.key));
						onMoved?.(moved);
					}}
				/>
			)}
			{workspaceId && filesToFolder && (
				<MoveToFolderDialog
					workspaceId={workspaceId}
					files={filesToFolder.items.flatMap((item) =>
						item.outputId
							? [{ outputId: item.outputId, title: item.title }]
							: [],
					)}
					folders={folders}
					initialTarget={filesToFolder.initialTarget}
					onClose={() => setFilesToFolder(null)}
					onMoved={(files) => {
						const moved = filesToFolder.items.filter((item) =>
							files.some((file) => file.outputId === item.outputId),
						);
						removeFromSelection(moved.map((item) => item.key));
					}}
				/>
			)}
			<div className="workspace-outputs-footer">
				<FooterRow
					label={OS_COPY.workspace.overview}
					icon={
						<Books aria-hidden className="workspace-outputs-icon" size={16} />
					}
					railed={railed}
					current={canvasView === "library"}
					onClick={onBrowseLibrary}
					data-workspace-outputs-library=""
				/>
				<FooterRow
					label="Work"
					icon={
						<Kanban aria-hidden className="workspace-outputs-icon" size={16} />
					}
					railed={railed}
					current={canvasView === "work"}
					onClick={onOpenWork}
					data-workspace-outputs-work=""
				/>
				<FooterRow
					label="Agents"
					icon={
						<Robot aria-hidden className="workspace-outputs-icon" size={16} />
					}
					railed={railed}
					current={canvasView === "agents"}
					onClick={onOpenAgents}
					data-workspace-outputs-agents=""
				/>
			</div>
		</div>
	);
}

export const WORKSPACE_OUTPUTS_PANEL_ID = "workspace-outputs-panel";

export function WorkspaceOutputsPanel({
	expanded,
	workspaceId,
	onOfficeEditorCreated,
	...list
}: Omit<
	WorkspaceOutputsListProps,
	"railed" | "emptyActions" | "newFolderRequest"
> & {
	expanded: boolean;
	workspaceId?: string;
	onOfficeEditorCreated?: (gadgetId: string) => void;
}) {
	const count = list.loading || list.error ? null : list.items.length;
	const upload = useWorkspaceFileUploads(workspaceId ?? null);
	const [newFolderRequest, setNewFolderRequest] = useState(0);
	const newMenu = workspaceId && (
		<NewResourceMenu
			variant={count === 0 ? "default" : "ghost"}
			workspaceId={workspaceId}
			onUpload={upload.pick}
			onNewFolder={
				count ? () => setNewFolderRequest((request) => request + 1) : undefined
			}
			onCreated={(output) => list.onSelect({ type: "output", id: output.id })}
			onAppCreated={(gadget) => {
				if (onOfficeEditorCreated) onOfficeEditorCreated(gadget.id);
				else list.onSelect({ type: "gadget", id: gadget.id });
			}}
		/>
	);
	return (
		<aside
			{...upload.dropHandlers}
			aria-label="Workspace files"
			className="workspace-outputs-panel relative"
			data-expanded={expanded}
			id={WORKSPACE_OUTPUTS_PANEL_ID}
		>
			<header className="workspace-outputs-header">
				<h2 className="workspace-outputs-heading">
					Files
					{count ? <Badge variant="secondary">{count}</Badge> : null}
				</h2>
				{expanded && count !== 0 && <div className="ml-auto">{newMenu}</div>}
			</header>
			{upload.picker}
			{expanded && upload.progress}
			<WorkspaceOutputsList
				key={workspaceId}
				{...list}
				railed={!expanded}
				workspaceId={workspaceId}
				newFolderRequest={newFolderRequest}
				emptyActions={
					expanded && workspaceId ? (
						<div className="flex flex-wrap justify-center gap-2">
							{newMenu}
							<Button size="sm" variant="outline" onClick={upload.pick}>
								Upload
							</Button>
						</div>
					) : undefined
				}
			/>
			{upload.dropOverlay}
		</aside>
	);
}
