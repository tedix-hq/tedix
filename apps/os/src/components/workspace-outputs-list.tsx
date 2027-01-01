import { germanCopy } from "@/shared/os-copy-de";
import { useQuery } from "@tanstack/react-query";
import { outputFolderName } from "@tedix/api-contract/utils/os-output-folder";
import { osSharesQueryOptions } from "@/lib/query-options/workspaces";
import { shareStatus } from "@/components/share-status";
import { ListSkeleton } from "@/components/list-skeleton";
import { EditableFileCopiesDialog } from "@/components/editable-file-copies-dialog";
import { FileSelectionBar } from "@/components/file-selection-bar";
import { WorkspaceFileSourceStatus } from "@/components/workspace-file-source-status";
import { FileUnreadDot } from "@/components/unread-badge";
import { OS_COPY } from "@/shared/os-copy";
import {
	browserStorage,
	isWorkspaceOutputsItemSelected,
	persistOpenFolders,
	restoreOpenFolders,
	visibleWorkspaceOutputs,
	workspaceOutputsTree,
	workspaceFilesPage,
	WORKSPACE_FILES_PAGE_SIZE,
	type WorkspaceOutputsFolder,
	type WorkspaceOutputsPanelItem,
} from "@/components/workspace-outputs-model";
import {
	Books,
	CaretLeft,
	CaretRight,
	Kanban,
	PushPin,
	Robot,
	SquaresFour,
	Tray,
} from "@phosphor-icons/react";
import {
	type CSSProperties,
	type MouseEvent,
	type ReactElement,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Empty } from "@/components/kumo/empty";
import { SearchInput } from "@/components/kumo/search-input";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { fileTypeOfKind } from "@/components/outputs-labels";
import { WorkspaceFolderRow } from "@/components/workspace-folder-menu";
import {
	useWorkspaceMenuHandle,
	type WorkspaceItemMenuProps,
	WorkspaceItemMenus,
	WorkspaceItemRow,
} from "@/components/workspace-item-menu";
import type { CollabParticipant } from "@/collab/presence";
import {
	FilePresenceAvatars,
	presenceByDocKey,
} from "@/components/canvas-presence";
import { canvasDocKey, type CanvasDocSelection } from "@/lib/canvas-search";
import { relativeTime } from "@/lib/time";
import { useWorkspaceOutputsListActions } from "./workspace-outputs-list-actions";

/** A list longer than a screen gets a search field. */
const SEARCHABLE_FILES = 20;

function OutputKindIcon({
	kind,
	selected,
}: {
	kind: WorkspaceOutputsPanelItem["kind"];
	selected: boolean;
}) {
	const Icon = kind === "app" ? SquaresFour : fileTypeOfKind(kind).icon;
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

export type WorkspaceOutputsListProps = {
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
	requestedFolder?: string;
	canRename?: boolean;
	onMoved?: (items: WorkspaceOutputsPanelItem[]) => void;
	emptyActions?: ReactElement;
	uploadInProgress?: boolean;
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
	requestedFolder,
	canRename,
	onMoved,
	emptyActions,
	uploadInProgress,
	newFolderRequest = 0,
}: WorkspaceOutputsListProps) {
	const [selection, setSelection] = useState<ReadonlySet<string>>(new Set());
	const inFiles = useMemo(
		() => presenceByDocKey(participants ?? []),
		[participants],
	);
	/** After "Select" in a file's menu, a plain press adds or removes files. */
	const [selecting, setSelecting] = useState(false);
	const anchor = useRef<string | null>(null);
	const [openFolders, setOpenFolders] = useState<ReadonlySet<string>>(() =>
		workspaceId ? restoreOpenFolders(browserStorage(), workspaceId) : new Set(),
	);
	const setFolderOpen = (path: string, open: boolean) => {
		const next = new Set(openFolders);
		if (open) next.add(path);
		else next.delete(path);
		setOpenFolders(next);
		if (workspaceId) persistOpenFolders(browserStorage(), workspaceId, next);
	};
	const [pages, setPages] = useState<ReadonlyMap<string, number>>(new Map());
	const [searchPage, setSearchPage] = useState(0);
	const [query, setQuery] = useState("");
	const revealedFile = useRef<string | undefined>(undefined);
	const scrollToRow = useCallback((row: HTMLLIElement | null) => {
		if (row)
			requestAnimationFrame(() => {
				if (row.isConnected) row.scrollIntoView({ block: "nearest" });
			});
	}, []);
	const scrollToLinkedFolder = useCallback((row: HTMLLIElement | null) => {
		if (row)
			requestAnimationFrame(() => {
				if (row.isConnected) row.scrollIntoView({ block: "start" });
			});
	}, []);
	const searchable = !railed && items.length > SEARCHABLE_FILES;
	const words = searchable
		? query.normalize("NFC").toLocaleLowerCase().split(/\s+/).filter(Boolean)
		: [];
	const search = words.join(" ");
	const folderTree = useMemo(() => workspaceOutputsTree(items), [items]);
	const tree = useMemo(() => {
		// The rail is too narrow for folders; the icon list stays flat.
		if (railed || !workspaceId) return { items: [...items], folders: [] };
		if (!search) return folderTree;
		// Found files stand together, whatever folder is closed.
		return {
			items: items.filter((item) => {
				const text = `${item.title} ${item.kindLabel} ${item.folderPath ?? ""}`
					.normalize("NFC")
					.toLocaleLowerCase();
				return search.split(" ").every((word) => text.includes(word));
			}),
			folders: [],
		};
	}, [items, railed, search, folderTree, workspaceId]);
	const pageFor = useCallback(
		(rows: WorkspaceOutputsPanelItem[], path: string) =>
			workspaceFilesPage(rows, search ? searchPage : (pages.get(path) ?? 0)),
		[search, searchPage, pages],
	);
	const orderedItems = useMemo(
		() =>
			railed
				? tree.items
				: visibleWorkspaceOutputs(
						tree,
						openFolders,
						(rows, path) => pageFor(rows, path).items,
					),
		[tree, openFolders, pageFor, railed],
	);
	const folders = useMemo(() => {
		const walk = (folder: WorkspaceOutputsFolder): string[] => [
			folder.path,
			...folder.folders.flatMap(walk),
		];
		return folderTree.folders.flatMap(walk);
	}, [folderTree]);
	const activeItem = items.find((item) =>
		isWorkspaceOutputsItemSelected(item, selectedDoc),
	);
	const activeKey = activeItem?.key;
	const activePath = activeItem?.folderPath ?? "";
	const activePage = activeItem
		? Math.floor(
				items
					.filter((item) => (item.folderPath ?? "") === activePath)
					.indexOf(activeItem) / WORKSPACE_FILES_PAGE_SIZE,
			)
		: 0;
	const revealFolder = useCallback((path: string) => {
		setOpenFolders((current) => {
			const next = new Set(current);
			let folder = "";
			for (const part of path.split("/")) {
				folder = folder ? `${folder}/${part}` : part;
				next.add(folder);
			}
			return next;
		});
	}, []);
	useEffect(() => {
		if (!requestedFolder) return;
		setQuery("");
		setSearchPage(0);
		anchor.current = null;
		setSelecting(false);
		setSelection(new Set());
		revealFolder(requestedFolder);
	}, [requestedFolder, revealFolder]);
	useEffect(() => {
		if (requestedFolder || revealedFile.current === activeKey) return;
		revealedFile.current = activeKey;
		if (!activeKey) return;
		if (activePath) revealFolder(activePath);
		setPages((current) => new Map(current).set(activePath, activePage));
	}, [requestedFolder, activeKey, activePath, activePage, revealFolder]);
	const selectedItems = orderedItems.filter((item) => selection.has(item.key));
	const visibleKeys = useMemo(
		() => new Set(orderedItems.map((item) => item.key)),
		[orderedItems],
	);
	useEffect(() => {
		if (railed) return;
		setSelection((current) => {
			const next = new Set([...current].filter((key) => visibleKeys.has(key)));
			return next.size === current.size ? current : next;
		});
		if (anchor.current && !visibleKeys.has(anchor.current))
			anchor.current = null;
	}, [visibleKeys, railed]);
	const [copySelection, setCopySelection] = useState<
		{ outputIds: string[] } | { folderPath: string }
	>();
	const copyUploads = selectedItems.flatMap((item) =>
		item.uploadedFile && item.outputId ? [item.outputId] : [],
	);
	const hasSelection = selectedItems.length > 0;
	const clearSelection = () => {
		anchor.current = null;
		setSelecting(false);
		setSelection(new Set());
	};
	useEffect(() => {
		if (!hasSelection) setSelecting(false);
	}, [hasSelection]);
	const openRow = (item: WorkspaceOutputsPanelItem) => {
		if (!railed) revealedFile.current = item.key;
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
			clearSelection();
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
	const { bulkActions, dialogs, dragProps, dropOn, dropTarget, moveToFolder } =
		useWorkspaceOutputsListActions({
			workspaceId,
			items,
			selectedItems,
			folders,
			newFolderRequest,
			removeFromSelection,
			onMoved,
		});
	const clickRow = (event: MouseEvent, item: WorkspaceOutputsPanelItem) => {
		if (event.metaKey || event.ctrlKey || (selecting && !event.shiftKey)) {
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
	const menus = useWorkspaceMenuHandle();
	const hasMenus = Boolean(workspaceId) && !railed;
	const [renaming, setRenaming] = useState<string | null>(null);
	const menuItem = (
		item: WorkspaceOutputsPanelItem,
	): WorkspaceItemMenuProps["item"] => ({
		title: item.title,
		kindLabel: item.kindLabel,
		outputId: item.outputId,
		gadgetId:
			item.doc.type === "gadget" && !item.outputId ? item.doc.id : undefined,
		editorGadgetId:
			item.doc.type === "gadget" ? item.doc.id : item.mediaEditorId,
		pinned: item.pinnedAt != null,
		folderPath: item.folderPath ?? null,
	});
	const menuFor = (key: string): WorkspaceItemMenuProps | null => {
		const item = items.find((row) => row.key === key);
		if (!item || !workspaceId) return null;
		return {
			workspaceId,
			canRename,
			canUploadVersion: canRename && item.uploadedFile,
			canStartPresentation: canRename && item.kind === "document",
			outputKind:
				item.kind === "document" || item.kind === "docx"
					? "document"
					: undefined,
			item: menuItem(item),
			onMoveToFolder: item.outputId ? () => moveToFolder(item) : undefined,
			bulkActions: selection.has(key) ? bulkActions : undefined,
			onSelectMore: () => {
				anchor.current = item.key;
				setSelecting(true);
				setSelection(new Set([item.key]));
			},
			onOpen: () => openRow(item),
			onRename: () => setRenaming(item.key),
			onDraftCreated: onOpenAppDraft,
			onMoved: () => onMoved?.([item]),
		};
	};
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
									aria-label={germanCopy("Pinned", "Angeheftet")}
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
		return (
			<li
				key={item.key}
				ref={selected && !requestedFolder && !search ? scrollToRow : undefined}
				style={{ "--workspace-outputs-depth": depth } as CSSProperties}
				draggable={Boolean(workspaceId && !railed && item.outputId)}
				{...dragProps(item, checked)}
			>
				{workspaceId && hasMenus ? (
					<WorkspaceItemRow
						itemKey={item.key}
						workspaceId={workspaceId}
						item={menuItem(item)}
						handle={menus}
						renaming={renaming === item.key}
						onRenamed={() => setRenaming(null)}
					>
						{row}
					</WorkspaceItemRow>
				) : (
					row
				)}
				{!railed &&
					!selecting &&
					workspaceId &&
					item.outputId &&
					item.uploadedFile &&
					item.kind !== "image" &&
					item.kind !== "audio" &&
					item.kind !== "video" && (
						<WorkspaceFileSourceStatus
							workspaceId={workspaceId}
							outputId={item.outputId}
							revisionId={item.currentRevisionId}
						/>
					)}
			</li>
		);
	};
	const folderShares = useQuery({
		...osSharesQueryOptions({
			resourceType: "folder",
			resourceId: workspaceId ?? "",
		}),
		enabled: Boolean(workspaceId) && tree.folders.length > 0,
		staleTime: 30_000,
		retry: false,
	});
	const sharedFolders = new Set(
		folderShares.data?.items.flatMap((share) =>
			share.folderPath && shareStatus(share) === "active"
				? [share.folderPath]
				: [],
		),
	);
	const renderFiles = (
		rows: WorkspaceOutputsPanelItem[],
		path: string,
		depth: number,
	) => {
		if (railed) return rows.map((item) => renderItem(item, depth));
		const page = pageFor(rows, path);
		const label = path
			? outputFolderName(path)
			: search
				? germanCopy("Search results", "Suchergebnisse")
				: germanCopy("Files outside folders", "Dateien außerhalb von Ordnern");
		const changePage = (next: number) => {
			if (search) setSearchPage(next);
			else setPages((current) => new Map(current).set(path, next));
		};
		return (
			<>
				{page.last > 0 && (
					<li style={{ "--workspace-outputs-depth": depth } as CSSProperties}>
						<div
							role="group"
							aria-label={label}
							className="flex items-center gap-1"
						>
							<Button
								aria-label={germanCopy("Previous files", "Vorherige Dateien")}
								size="icon-sm"
								className="coarse:min-h-11 coarse:min-w-11"
								variant="ghost"
								disabled={page.page === 0}
								onClick={() => changePage(page.page - 1)}
							>
								<CaretLeft size={14} />
							</Button>
							<span className="type-tedix-caption" aria-live="polite">
								{page.start + 1}–{page.start + page.items.length} /{" "}
								{rows.length}
							</span>
							<Button
								aria-label={germanCopy("Next files", "Nächste Dateien")}
								size="icon-sm"
								className="coarse:min-h-11 coarse:min-w-11"
								variant="ghost"
								disabled={page.page === page.last}
								onClick={() => changePage(page.page + 1)}
							>
								<CaretRight size={14} />
							</Button>
						</div>
					</li>
				)}
				{page.items.map((item) => renderItem(item, depth))}
			</>
		);
	};
	const renderFolder = (
		folder: WorkspaceOutputsFolder,
		depth: number,
	): ReactElement => (
		<li
			key={`folder:${folder.path}`}
			aria-label={`Folder ${folder.path}`}
			ref={folder.path === requestedFolder ? scrollToLinkedFolder : undefined}
		>
			<WorkspaceFolderRow
				workspaceId={workspaceId!}
				path={folder.path}
				count={folder.count}
				depth={depth}
				shared={sharedFolders.has(folder.path)}
				open={openFolders.has(folder.path)}
				onOpenChange={(open) => setFolderOpen(folder.path, open)}
				dropProps={dropOn(folder.path)}
				dropActive={dropTarget === folder.path}
				onEditableCopies={
					canRename
						? () => setCopySelection({ folderPath: folder.path })
						: undefined
				}
			>
				<ul className="workspace-outputs-list" role="group">
					{openFolders.has(folder.path) && (
						<>
							{folder.folders.map((child) => renderFolder(child, depth + 1))}
							{renderFiles(folder.items, folder.path, depth + 1)}
						</>
					)}
				</ul>
			</WorkspaceFolderRow>
		</li>
	);
	const list = (
		<ul
			className="workspace-outputs-list"
			aria-label={germanCopy("Files", "Dateien")}
			data-drop-active={dropTarget === "" || undefined}
			{...(hasMenus ? dropOn(null) : {})}
		>
			{workspaceId && tree.folders.map((folder) => renderFolder(folder, 0))}
			{renderFiles(tree.items, "", 0)}
		</ul>
	);
	return (
		<div className="workspace-outputs-body">
			{searchable && !loading && !error ? (
				<SearchInput
					aria-label="Search this workspace’s files"
					containerClassName="workspace-outputs-search"
					placeholder={germanCopy("Search files", "Dateien durchsuchen")}
					value={query}
					onChange={(event) => {
						setQuery(event.target.value);
						setSearchPage(0);
						// Nothing out of sight stays selected.
						clearSelection();
					}}
				/>
			) : null}
			{hasSelection && !railed ? (
				<FileSelectionBar
					count={selectedItems.length}
					className="workspace-outputs-selection"
					download={
						workspaceId
							? {
									workspaceId,
									outputIds: selectedItems.flatMap(({ outputId }) =>
										outputId ? [outputId] : [],
									),
								}
							: undefined
					}
					actions={[
						{
							control: "selectAll",
							run: () =>
								setSelection(new Set(orderedItems.map((item) => item.key))),
						},
						{
							control: "editableCopies",
							hidden: !canRename || !copyUploads.length,
							run: () => setCopySelection({ outputIds: copyUploads }),
						},
						{ control: "moveFolder", run: bulkActions.moveFolder },
						{ control: "moveWorkspace", run: bulkActions.move },
						{ control: "archive", run: bulkActions.archive },
						{ control: "clear", run: clearSelection },
					]}
				/>
			) : null}
			{loading ? (
				<div className="workspace-outputs-skeleton" aria-hidden>
					<ListSkeleton rows={3} rowClassName="h-7" />
				</div>
			) : error ? (
				<LoadError
					className="workspace-outputs-empty"
					title={germanCopy(
						"Files are unavailable",
						"Dateien sind nicht verfügbar",
					)}
					onRetry={onRetry}
					retrying={retrying}
				/>
			) : items.length === 0 ? (
				!uploadInProgress && (
					<Empty
						appearance="quiet"
						className="workspace-outputs-empty"
						data-workspace-outputs-empty=""
						description={
							emptyActions
								? germanCopy(
										"Choose New to start a document, or Upload to add files.",
										"Wähle Neu für ein Dokument oder Hochladen für vorhandene Dateien.",
									)
								: undefined
						}
						icon={<Tray aria-hidden size={20} />}
						title={germanCopy("No files yet", "Noch keine Dateien")}
						contents={emptyActions}
					/>
				)
			) : searchable && search && tree.items.length === 0 ? (
				<Empty
					appearance="quiet"
					className="workspace-outputs-empty"
					title={germanCopy("No matching files", "Keine passenden Dateien")}
				/>
			) : hasMenus ? (
				<WorkspaceItemMenus handle={menus} menuFor={menuFor}>
					{list}
				</WorkspaceItemMenus>
			) : (
				list
			)}
			{dialogs}
			{workspaceId && copySelection && (
				<EditableFileCopiesDialog
					selection={{ workspaceId, ...copySelection }}
					onClose={() => setCopySelection(undefined)}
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
					label={germanCopy("Work", "Aufgaben")}
					icon={
						<Kanban aria-hidden className="workspace-outputs-icon" size={16} />
					}
					railed={railed}
					current={canvasView === "work"}
					onClick={onOpenWork}
					data-workspace-outputs-work=""
				/>
				<FooterRow
					label={germanCopy("Agents", "Agenten")}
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
