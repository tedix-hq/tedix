import { germanCopy } from "@/shared/os-copy-de";
import "./outputs-page.css";
import {
	type ArchivedFolder,
	ArchivedFolderPreview,
} from "@/components/archived-folder-preview";
import { NewResourceMenu } from "@/components/create-document-dialog";
import { PublicLinksDialog } from "@/components/public-links-dialog";
import { FileSelectionBar } from "@/components/file-selection-bar";
import { FilesUploadDialog } from "@/components/files-upload-dialog";
import { LoadError } from "@/components/kumo/alert";
import { Button } from "@/components/kumo/button";
import { Collection } from "@/components/kumo/page";
import { ListLayout, PageShell } from "@/components/kumo/page-shell";
import { SearchInput } from "@/components/kumo/search-input";
import { SegmentedControl } from "@/components/kumo/segmented-control";
import { Skeleton } from "@/components/kumo/skeleton";
import { Tabs, TabsList, TabsTrigger } from "@/components/kumo/tabs";
import { Text } from "@/components/kumo/text";
import { toast } from "@/components/kumo/toast";
import { ListEmpty, ListState } from "@/components/list-state";
import { OutputCard } from "@/components/output-card";
import { DeleteOutputDialog, RenameDialog } from "@/components/output-dialogs";
import { MoveToFolderDialog } from "@/components/output-folder-dialog";
import { MoveOutputDialog } from "@/components/output-move-dialog";
import {
	byArchiveTime,
	type FileSort,
	fileTab,
	initialLayout,
	KIND_FILTERS,
	type KindFilter,
	kindLabel,
	type Layout,
	persistLayout,
	UPLOAD_ONLY_FILTERS,
} from "@/components/outputs-labels";
import {
	FileTypeSelect,
	type ScopeFilter,
	ScopeSelect,
	SortSelect,
} from "@/components/outputs-scope-select";
import { useOutputsWebMcpTools } from "@/components/outputs-webmcp-tools";
import { ShareDialog } from "@/components/share-controls";
import { SharedWithMe, useSharedWithMe } from "@/components/shared-with-me";
import { WorkspaceAppCard } from "@/components/workspace-app-cards";
import { useOsFormattingPreferences } from "@/lib/format";
import { getOsSurface } from "@/lib/os-surfaces";
import { osQuery } from "@/lib/os-query-options";
import {
	canEditOutputs,
	outputOpenAffordance,
	READ_ONLY_OUTPUT_VIEW,
} from "@/lib/output-navigation";
import {
	activeOutputLibraryQueryOptions,
	archivedOutputLibraryQueryOptions,
	fileSearchQueryOptions,
} from "@/lib/query-options/workspaces";
import { SURFACE_ICONS } from "@/lib/surface-icons";
import { useLibraryApps } from "@/lib/use-library-apps";
import { useDuplicateOutput } from "@/lib/use-duplicate-output";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useOutputLibraryMutations } from "@/lib/use-output-library-mutations";
import { useOutputLibrarySelection } from "@/lib/use-output-library-selection";
import { Folder, List as ListIcon, SquaresFour } from "@phosphor-icons/react";
import { useInfiniteQuery, useQueries, useQuery } from "@tanstack/react-query";
import { useLocation, useNavigate } from "@tanstack/react-router";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import { hasWords, searchWords } from "@tedix/api-contract/utils/search-words";
import {
	Component,
	type KeyboardEvent,
	type MouseEvent,
	type ReactNode,
	type RefObject,
	useEffect,
	useRef,
	useState,
} from "react";

const OUTPUT_LIBRARY_PAGE_SIZE = 60;
const FILE_OPEN_LINK = "a[href][data-file-open]";
const GRID_CLASSES =
	"output-library-items m-0 grid grid-cols-1 list-none gap-4 p-0 sm:grid-cols-2 xl:grid-cols-3 2xl:grid-cols-4";
// Bounded on phones like every collection, flat hairline rows from `md`.
const LIST_CLASSES =
	"grid-cols-1 border-kumo-hairline md:rounded-none md:border-x-0 [&>li]:min-h-16 [&>li]:border-kumo-hairline [&>li:not(:last-child)]:border-b";

function useFileSearch(
	status: "active" | "archived",
	search: string,
	enabled: boolean,
) {
	const result = useInfiniteQuery({
		...fileSearchQueryOptions(status, search),
		enabled,
		retry: false,
	});
	// Counts and title priority need every matching page, across all makers.
	const { hasNextPage, isFetching, isError, fetchNextPage } = result;
	useEffect(() => {
		if (enabled && hasNextPage && !isFetching && !isError) void fetchNextPage();
	}, [enabled, hasNextPage, isFetching, isError, fetchNextPage]);
	return result;
}

type FilesHistoryEntry = {
	query: string;
	kind: KindFilter;
	scope: ScopeFilter;
	sort: FileSort;
	layout: Layout;
	visibleLimit: number;
	allShared: boolean;
	fileKey: string;
	fileOffset: number;
	scrollTop: number;
};

// Tab-local snapshots, keyed by router history entry rather than the Files URL.
const filesHistory = new Map<string, FilesHistoryEntry>();

export function OutputsPage() {
	const entryKey = useLocation({
		select: (location) => location.state.__TSR_key,
	});
	return <FilesLibrary key={entryKey} entryKey={entryKey} />;
}

function FilesLibrary({ entryKey }: { entryKey: string | undefined }) {
	useOsFormattingPreferences();
	useOutputsWebMcpTools();
	const surface = getOsSurface("outputs");
	const EmptyIcon = SURFACE_ICONS.outputs;
	const navigate = useNavigate();
	const duplicate = useDuplicateOutput(
		(copy) =>
			void navigate({
				to: "/outputs/$outputId",
				params: { outputId: copy.id },
			}),
	);
	const apps = useLibraryApps();
	// Until permissions load, nobody is promised editing or deleting.
	const permissions = useOsOperationalContext().data?.authority.permissions;
	const canEdit = canEditOutputs(permissions);
	const canDelete = permissions?.includes("os:admin") ?? false;
	const [entry] = useState(() =>
		entryKey ? filesHistory.get(entryKey) : undefined,
	);
	const restore = useRef(entry);
	const pageRef = useRef<HTMLElement>(null);
	const [query, setQuery] = useState(entry?.query ?? "");
	const searchInputRef = useRef<HTMLInputElement>(null);
	const renameTrigger = useRef<HTMLButtonElement | null>(null);
	const [kind, setKind] = useState<KindFilter>(entry?.kind ?? "all");
	const [scope, setScope] = useState<ScopeFilter>(entry?.scope ?? "all");
	const [sort, setSort] = useState<FileSort>(entry?.sort ?? "updated");
	const [layout, setLayout] = useState(() => entry?.layout ?? initialLayout());
	const [visibleLimit, setVisibleLimit] = useState(
		entry?.visibleLimit ?? OUTPUT_LIBRARY_PAGE_SIZE,
	);
	const [allShared, setAllShared] = useState(entry?.allShared ?? false);
	const uploadInput = useRef<HTMLInputElement>(null);
	const [uploadFiles, setUploadFiles] = useState<File[]>([]);
	const selection = useOutputLibrarySelection();
	const [showArchivedFiles, setShowArchivedFiles] = useState(false);
	const [archivedFolder, setArchivedFolder] = useState<ArchivedFolder | null>(
		null,
	);
	const [folderPreviewOpen, setFolderPreviewOpen] = useState(false);
	const [move, setMove] = useState<{
		destination: "folder" | "workspace";
		files: {
			outputId: string;
			title: string;
			workspaceId: string | null;
			folderPath: string | null;
		}[];
		sourceIds: string[];
		currentFolder?: string | null;
	} | null>(null);
	const [shareTarget, setShareTarget] = useState<{
		item: OsOutputLibraryItem;
		trigger: HTMLButtonElement | null;
	} | null>(null);
	const [shareOpen, setShareOpen] = useState(false);
	useEffect(() => persistLayout(layout), [layout]);
	const outputLibraryOptions = activeOutputLibraryQueryOptions({
		includeMakers: true,
	});
	const archivedLibraryOptions = archivedOutputLibraryQueryOptions({
		includeMakers: true,
	});
	const activeOutputs = useQuery({
		...outputLibraryOptions,
		retry: false,
	});
	const [typeMenuOpen, setTypeMenuOpen] = useState(false);
	const archivedOutputs = useQuery({
		...archivedLibraryOptions,
		enabled: kind === "archived" || typeMenuOpen,
		retry: false,
	});
	const library = kind === "archived" ? archivedOutputs : activeOutputs;
	const queryOptions =
		kind === "archived"
			? archivedOutputLibraryQueryOptions
			: activeOutputLibraryQueryOptions;
	const maker =
		typeof scope === "object" ? { id: scope.id, kind: scope.kind } : undefined;
	const trimmedQuery = query.trim();
	const serverSearch = searchWords(trimmedQuery).join(" ");
	const remoteMaker = Boolean(
		!serverSearch && maker && library.data?.truncated && kind !== "app",
	);
	const makerOutputs = useQuery({
		...queryOptions({ maker }),
		enabled: remoteMaker,
		retry: false,
	});
	const outputs = remoteMaker ? makerOutputs : library;
	const [debouncedSearch, setDebouncedSearch] = useState("");
	useEffect(() => {
		const timeout = window.setTimeout(
			() => setDebouncedSearch(serverSearch),
			250,
		);
		return () => window.clearTimeout(timeout);
	}, [serverSearch]);
	const searchReady = serverSearch !== "" && serverSearch === debouncedSearch;
	const activeSearch = useFileSearch("active", debouncedSearch, searchReady);
	const archivedSearch = useFileSearch(
		"archived",
		debouncedSearch,
		searchReady && (kind === "archived" || !!archivedOutputs.data),
	);
	const remoteSearch = kind === "archived" ? archivedSearch : activeSearch;
	const searchPending =
		serverSearch !== "" &&
		(!searchReady ||
			remoteSearch.isPending ||
			(remoteSearch.hasNextPage && !remoteSearch.isError));
	const searchFailed = searchReady && remoteSearch.isError;
	const {
		rename,
		archive,
		restoreOutput,
		isRestoring,
		remove,
		renameTarget,
		setRenameTarget,
		deleteTarget,
		setDeleteTarget,
		deleteDependents,
		setDeleteDependents,
	} = useOutputLibraryMutations(outputLibraryOptions, archivedLibraryOptions);
	const fileActionsBusy = selection.busy || archive.isPending || isRestoring;
	const normalizedQuery = trimmedQuery.toLocaleLowerCase();
	const matchesScope = (item: OsOutputLibraryItem) =>
		maker
			? Boolean(item.creatorName) &&
				item.output.createdByKind === maker.kind &&
				item.output.createdById === maker.id
			: scope === "all" || item.scope === scope;
	const matchesKind = (item: OsOutputLibraryItem) =>
		kind === "all" || kind === "archived" || fileTab(item) === kind;
	const matchingApps = apps.items.filter(({ gadget, workspace }) =>
		`${gadget.name} ${gadget.description ?? ""} ${workspace.name} app`
			.toLocaleLowerCase()
			.includes(normalizedQuery),
	);
	const appsInScope = matchingApps.filter(
		(item) => scope === "all" || item.scope === scope,
	);
	const showApps = !maker && (kind === "all" || kind === "app");
	const visibleApps = showApps ? appsInScope : [];
	const matches = (
		result: typeof activeSearch,
		recent?: OsOutputLibraryItem[],
	) => {
		if (!serverSearch) return recent;
		if (!searchReady) return;
		if (!result.data) return;
		const files = new Map<string, OsOutputLibraryItem>();
		for (const page of result.data.pages)
			for (const item of page.items) files.set(item.output.id, item);
		return [...files.values()];
	};
	const activeMatches = matches(activeSearch, activeOutputs.data?.items) ?? [];
	const archivedMatches = matches(archivedSearch, archivedOutputs.data?.items);
	const archivedSearchResults = new Map(
		archivedMatches?.map((item) => [item.output.id, item]),
	);
	if (kind === "archived" && serverSearch) {
		for (const item of archivedOutputs.data?.items ?? []) {
			const folder = item.output.folderArchive;
			if (
				folder &&
				hasWords(folder.path, serverSearch) &&
				!archivedSearchResults.has(item.output.id)
			)
				archivedSearchResults.set(item.output.id, item);
		}
	}
	const currentMatches = remoteMaker
		? (makerOutputs.data?.items ?? [])
		: undefined;
	const searchResults =
		currentMatches ??
		(kind === "archived" ? [...archivedSearchResults.values()] : activeMatches);
	const activeInScope = (
		kind === "archived" ? activeMatches : searchResults
	).filter(matchesScope);
	const inKind = searchResults.filter(matchesKind);
	const scopedOutputs = inKind.filter(matchesScope);
	const archivedFolders = new Map<string, ArchivedFolder>();
	if (kind === "archived") {
		for (const { output, workspace } of scopedOutputs) {
			const folder = output.folderArchive;
			if (workspace && folder && !archivedFolders.has(folder.id))
				archivedFolders.set(folder.id, {
					...folder,
					workspaceId: workspace.id,
					workspaceName: workspace.name,
				});
		}
	}
	const visibleFolders = showArchivedFiles ? [] : [...archivedFolders.values()];
	if (sort === "title")
		visibleFolders.sort((a, b) =>
			a.path.localeCompare(b.path, undefined, { numeric: true }),
		);
	const visibleOutputs =
		kind === "archived" && !showArchivedFiles
			? scopedOutputs.filter(
					({ output, workspace }) => !workspace || !output.folderArchive,
				)
			: scopedOutputs;
	if (sort === "title")
		visibleOutputs.sort((a, b) =>
			a.output.title.localeCompare(b.output.title, undefined, {
				numeric: true,
			}),
		);
	else if (kind === "archived") visibleOutputs.sort(byArchiveTime);
	if (serverSearch)
		visibleOutputs.sort(
			(a, b) =>
				Number(hasWords(b.output.title, serverSearch)) -
				Number(hasWords(a.output.title, serverSearch)),
		);
	const displayedFolders = visibleFolders.slice(0, visibleLimit);
	const displayedOutputs = visibleOutputs.slice(
		0,
		visibleLimit - displayedFolders.length,
	);
	const selecting = canEdit && selection.ids !== null;
	const selected = selecting
		? displayedOutputs.filter(({ output }) => selection.ids?.has(output.id))
		: [];
	// Moving requires a source workspace for every file. Folder paths only
	// name a shared destination when every file is in the same workspace.
	const sourceIds = [
		...new Set(
			selected.flatMap(({ workspace }) =>
				workspace?.status === "active" ? [workspace.id] : [],
			),
		),
	];
	const canMove =
		kind !== "archived" &&
		selected.length > 0 &&
		selected.every(({ workspace }) => workspace?.status === "active");
	const startMove = (destination: "folder" | "workspace") =>
		setMove({
			destination,
			files: selected.map(({ output }) => ({
				outputId: output.id,
				title: output.title,
				workspaceId: output.workspaceId,
				folderPath: output.folderPath ?? null,
			})),
			sourceIds,
			currentFolder:
				selected.length === 1
					? (selected[0]?.output.folderPath ?? null)
					: undefined,
		});
	const onMoved = (files: readonly { outputId: string }[]) =>
		selection.remove(files.map(({ outputId }) => outputId));
	const displayedApps = visibleApps.slice(
		0,
		Math.max(0, visibleLimit - displayedOutputs.length),
	);
	const visibleCount =
		visibleFolders.length + visibleApps.length + visibleOutputs.length;
	const displayedCount =
		displayedFolders.length + displayedApps.length + displayedOutputs.length;
	const hasMoreOutputs = displayedCount < visibleCount;
	const loading = outputs.isPending || (searchPending && visibleCount === 0);
	const hasFilters = Boolean(trimmedQuery) || scope !== "all";
	/** The list holds the newest 200 files, so a count from it can be too low. */
	const truncated = serverSearch
		? searchReady && remoteSearch.hasNextPage
		: outputs.data?.truncated;
	const changeKind = (value: KindFilter) => {
		selection.clear();
		setVisibleLimit(OUTPUT_LIBRARY_PAGE_SIZE);
		setKind(value);
	};
	const listedIds = new Set([
		...(serverSearch ? activeMatches : (activeOutputs.data?.items ?? [])).map(
			({ output }) => output.id,
		),
		...appsInScope.map(({ gadget }) => gadget.id),
	]);
	const showShared =
		kind !== "archived" && scope !== "mine" && !maker && !selecting;
	const shared = useSharedWithMe({
		kind,
		search: normalizedQuery,
		listed: listedIds,
		shown: showShared,
	});
	const sharedOutputCount = (filter: KindFilter) =>
		new Set(
			shared.matchingItems
				.filter(
					(share) =>
						share.resourceType === "output" &&
						share.outputKind !== null &&
						(filter === "all" || share.outputKind === filter),
				)
				.map((share) => share.resourceId),
		).size;
	const sharedScopeCount = sharedOutputCount(kind);
	// Archived shows a count only once its list has loaded. Received outputs
	// belong in the same type totals as files in the library list.
	const kindCounts = Object.fromEntries(
		KIND_FILTERS.map((filter) => [
			filter,
			filter === "archived"
				? (kind === "archived" ? searchResults : archivedMatches)?.filter(
						matchesScope,
					).length
				: filter === "all"
					? activeInScope.length +
						appsInScope.length +
						sharedOutputCount(filter)
					: filter === "app"
						? appsInScope.length
						: activeInScope.filter((item) => fileTab(item) === filter).length +
							sharedOutputCount(filter),
		]),
	) as Record<KindFilter, number | undefined>;
	const moreThanCounted = (filter: KindFilter) => {
		if (filter === "app" || !kindCounts[filter]) return false;
		const archived = filter === "archived";
		if (serverSearch)
			return (archived ? archivedSearch : activeSearch).hasNextPage;
		if (archived === (kind === "archived")) return truncated;
		return (archived ? archivedOutputs : activeOutputs).data?.truncated;
	};
	const typeCount = (filter: KindFilter) =>
		`${kindCounts[filter] ?? ""}${moreThanCounted(filter) ? "+" : ""}`;
	const restoringRows =
		outputs.isPending ||
		searchPending ||
		(showShared && shared.received.isPending);
	useEffect(() => {
		if (restoringRows || !restore.current) return;
		// TanStack restores scroll at route render, which can precede the results.
		const frame = requestAnimationFrame(() => {
			const saved = restore.current;
			const page = pageRef.current;
			restore.current = undefined;
			if (!saved || !page || document.activeElement !== document.body) return;
			const link = Array.from(
				page.querySelectorAll<HTMLAnchorElement>(FILE_OPEN_LINK),
			).find((candidate) => candidate.dataset.fileOpen === saved.fileKey);
			if (!link) {
				page.scrollTop = saved.scrollTop;
				return;
			}
			// Keep the file at the same spot even if the page has reflowed.
			const viewportTop = page.getBoundingClientRect().top;
			page.scrollTop +=
				link.getBoundingClientRect().top - viewportTop - saved.fileOffset;
			link.focus({ preventScroll: true });
			const { top, bottom } = link.getBoundingClientRect();
			if (top < viewportTop || bottom > viewportTop + page.clientHeight)
				link.scrollIntoView({ block: "nearest", inline: "nearest" });
		});
		return () => cancelAnimationFrame(frame);
	}, [restoringRows]);
	const appsInKind = kind === "all" || kind === "app" ? matchingApps : [];
	const sharingItems = remoteMaker
		? (library.data?.items ?? []).filter(matchesKind)
		: inKind;
	const scopeCounts = {
		all: sharingItems.length + appsInKind.length + sharedScopeCount,
		mine:
			sharingItems.filter((item) => item.scope === "mine").length +
			appsInKind.filter((item) => item.scope === "mine").length,
		organization:
			sharingItems.filter((item) => item.scope === "organization").length +
			appsInKind.filter((item) => item.scope === "organization").length +
			sharedScopeCount,
	};
	const makers = [...(library.data?.makers ?? [])].sort((a, b) =>
		a.name.localeCompare(b.name),
	);
	// Slides say Edit only where the person builds in the workspace: a
	// view-only ("use") member is never promised editing.
	const slideWorkspaceIds = canEdit
		? [
				...new Set(
					displayedOutputs.flatMap((item) =>
						item.output.kind === "presentation" &&
						item.workspace?.status === "active"
							? [item.workspace.id]
							: [],
					),
				),
			]
		: [];
	const workspaceAccess = useQueries({
		queries: slideWorkspaceIds.map((workspaceId) =>
			osQuery.osCollaborators.access.queryOptions({
				input: { workspaceId },
				staleTime: 30_000,
				retry: false,
			}),
		),
	});
	const editableWorkspaceIds = new Set(
		slideWorkspaceIds.filter(
			(_, index) => workspaceAccess[index]?.data?.role === "build",
		),
	);
	const affordanceOf = (item: OsOutputLibraryItem) =>
		outputOpenAffordance(item, {
			canEdit: editableWorkspaceIds.has(item.workspace?.id ?? ""),
		});
	const openStandaloneOutput = (item: OsOutputLibraryItem) =>
		void navigate({
			to: "/outputs/$outputId",
			params: { outputId: item.output.id },
		});
	const openReadOnlyOutput = (item: OsOutputLibraryItem) =>
		void navigate({
			to: "/outputs/$outputId",
			params: { outputId: item.output.id },
			search: { view: READ_ONLY_OUTPUT_VIEW },
		});
	const openWorkspace = (item: OsOutputLibraryItem) => {
		if (item.workspace)
			void navigate({
				to: "/workspace/$workspaceId",
				params: { workspaceId: item.workspace.id },
			});
	};

	const saveFilesEntry = (event: MouseEvent<HTMLElement>) => {
		if (
			!entryKey ||
			event.button !== 0 ||
			event.altKey ||
			event.ctrlKey ||
			event.metaKey ||
			event.shiftKey
		)
			return;
		const link =
			event.target instanceof Element
				? event.target.closest<HTMLAnchorElement>(FILE_OPEN_LINK)
				: null;
		const fileKey = link?.dataset.fileOpen;
		if (
			!link ||
			!fileKey ||
			link.origin !== window.location.origin ||
			link.target === "_blank"
		)
			return;
		filesHistory.set(entryKey, {
			query,
			kind,
			scope,
			sort,
			layout,
			visibleLimit,
			allShared,
			fileKey,
			fileOffset:
				link.getBoundingClientRect().top -
				event.currentTarget.getBoundingClientRect().top,
			scrollTop: event.currentTarget.scrollTop,
		});
	};
	const cancelRestore = () => {
		restore.current = undefined;
	};

	const moveSearchFocus = (event: KeyboardEvent<HTMLDivElement>) => {
		const down = event.key === "ArrowDown";
		if (
			!trimmedQuery ||
			selecting ||
			event.defaultPrevented ||
			event.nativeEvent.isComposing ||
			event.altKey ||
			event.ctrlKey ||
			event.metaKey ||
			event.shiftKey ||
			(!down && event.key !== "ArrowUp")
		)
			return;
		const links = Array.from(
			event.currentTarget.querySelectorAll<HTMLAnchorElement>(FILE_OPEN_LINK),
		);
		const input = searchInputRef.current;
		const index = links.findIndex((link) => link === event.target);
		if (index === -1 && (!down || event.target !== input)) return;
		const next = down ? links[index + 1] : (links[index - 1] ?? input);
		if (!next) return;
		event.preventDefault();
		next.focus();
	};

	return (
		<PageShell
			ref={pageRef}
			className="outputs-library"
			onClickCapture={saveFilesEntry}
			onPointerDownCapture={cancelRestore}
			onKeyDownCapture={cancelRestore}
			title={surface.label}
			description={surface.description}
			actions={
				canEdit && (
					<div className="flex flex-wrap items-center gap-2">
						<PublicLinksDialog />
						<NewResourceMenu
							size="default"
							onUpload={() => uploadInput.current?.click()}
							onAppCreated={(gadget) =>
								void navigate({
									to: "/workspace/$workspaceId",
									params: { workspaceId: gadget.workspaceId },
									search: {
										pane: "workpiece",
										workpiece: `gadget:${gadget.id}`,
									},
								})
							}
							onCreated={(output) => {
								if (output.workspaceId)
									void navigate({
										to: "/workspace/$workspaceId",
										params: { workspaceId: output.workspaceId },
										search: {
											pane: "workpiece",
											workpiece: `output:${output.id}`,
										},
									});
								else
									void navigate({
										to: "/outputs/$outputId",
										params: { outputId: output.id },
									});
							}}
						/>
					</div>
				)
			}
		>
			{canEdit && (
				<input
					ref={(input) => {
						uploadInput.current = input;
						if (!input) return;
						const cancelled = () =>
							toast.info(germanCopy("Upload cancelled", "Upload abgebrochen"));
						input.addEventListener("cancel", cancelled);
						return () => {
							uploadInput.current = null;
							input.removeEventListener("cancel", cancelled);
						};
					}}
					type="file"
					multiple
					className="hidden"
					aria-label={germanCopy(
						"Choose files to upload",
						"Dateien zum Hochladen auswählen",
					)}
					onChange={(event) => {
						const files = Array.from(event.currentTarget.files ?? []);
						event.currentTarget.value = "";
						if (files.length) setUploadFiles(files);
					}}
				/>
			)}
			{canEdit && uploadFiles.length > 0 && (
				<FilesUploadDialog
					files={uploadFiles}
					onClose={() => setUploadFiles([])}
					onUploaded={(outputId) => {
						setUploadFiles([]);
						void navigate({ to: "/outputs/$outputId", params: { outputId } });
					}}
				/>
			)}
			<ListLayout
				onKeyDown={moveSearchFocus}
				toolbarProps={{
					"aria-label": germanCopy(
						"File library controls",
						"Steuerung der Dateiübersicht",
					),
					className: "lg:flex-col lg:items-stretch",
				}}
				toolbar={
					<>
						<div className="flex w-full min-w-0 flex-wrap items-center gap-2">
							<SearchInput
								ref={searchInputRef}
								containerClassName="min-w-40 flex-1 sm:max-w-xs"
								aria-label={germanCopy("Search files", "Dateien durchsuchen")}
								maxLength={200}
								value={query}
								onChange={(event) => {
									selection.clear();
									if (
										event.target.value.trim().toLocaleLowerCase() !==
										normalizedQuery
									)
										setVisibleLimit(OUTPUT_LIBRARY_PAGE_SIZE);
									setQuery(event.target.value);
								}}
								placeholder={germanCopy("Search files", "Dateien durchsuchen")}
							/>
							<ScopeSelect
								value={scope}
								counts={scopeCounts}
								makers={makers}
								onChange={(value) => {
									selection.clear();
									setVisibleLimit(OUTPUT_LIBRARY_PAGE_SIZE);
									setScope(value);
								}}
							/>
							<SortSelect
								value={sort}
								archived={kind === "archived"}
								onChange={(value) => {
									selection.clear();
									setVisibleLimit(OUTPUT_LIBRARY_PAGE_SIZE);
									setSort(value);
								}}
							/>
							{canEdit && displayedOutputs.length > 0 && !selecting ? (
								// On a phone each file's own menu has Select.
								<Button
									className="max-sm:hidden"
									size="sm"
									variant="outline"
									disabled={fileActionsBusy}
									onClick={() => selection.select([])}
								>
									{germanCopy("Select", "Auswählen")}
								</Button>
							) : null}
						</div>
						<div className="flex w-full min-w-0 items-center gap-2">
							<FileTypeSelect
								value={kind}
								count={typeCount}
								onOpenChange={setTypeMenuOpen}
								onChange={changeKind}
							/>
							<Tabs
								className="min-w-0 flex-1 max-sm:hidden"
								value={kind}
								onValueChange={(value) => changeKind(value as KindFilter)}
							>
								<TabsList
									aria-label={germanCopy("Filter by type", "Nach Typ filtern")}
									variant="filter"
								>
									{KIND_FILTERS.filter(
										(filter) =>
											filter === kind ||
											kindCounts[filter] !== 0 ||
											!UPLOAD_ONLY_FILTERS.includes(filter),
									).map((filter) => (
										<TabsTrigger key={filter} value={filter}>
											<span className="flex items-center gap-1.5">
												<span>{kindLabel(filter)} </span>
												<span className="tabular-nums text-kumo-subtle">
													{typeCount(filter)}
												</span>
											</span>
										</TabsTrigger>
									))}
								</TabsList>
							</Tabs>
							<SegmentedControl
								ariaLabel={germanCopy("Layout", "Ansicht")}
								className="shrink-0"
								iconOnly
								value={layout}
								onValueChange={setLayout}
								options={[
									{
										value: "list",
										label: germanCopy("List view", "Listenansicht"),
										icon: <ListIcon aria-hidden size={16} />,
									},
									{
										value: "grid",
										label: germanCopy("Grid view", "Rasteransicht"),
										icon: <SquaresFour aria-hidden size={16} />,
									},
								]}
							/>
						</div>
					</>
				}
			>
				<FilesFocus page={pageRef} search={searchInputRef} />
				{selecting && (
					<FileSelectionBar
						count={selected.length}
						className="sticky top-0 z-20"
						busy={fileActionsBusy}
						download={{ outputIds: selected.map(({ output }) => output.id) }}
						actions={[
							{
								control: "selectAll",
								run: displayedOutputs.length
									? () => selection.select(displayedOutputs)
									: undefined,
							},
							{
								control: "moveFolder",
								hidden: !canMove || sourceIds.length !== 1,
								run: () => startMove("folder"),
							},
							{
								control: "moveWorkspace",
								hidden: !canMove,
								run: () => startMove("workspace"),
							},
							{
								control: kind === "archived" ? "restore" : "archive",
								run: selected.length
									? () =>
											kind === "archived"
												? selection.restore(selected)
												: selection.archive(selected)
									: undefined,
							},
							{ control: "clear", run: selection.clear },
						]}
					/>
				)}
				{showShared ? (
					<SharedWithMe
						{...shared}
						all={allShared}
						onShowAll={() => setAllShared(true)}
					/>
				) : null}
				{kind === "archived" && (
					<div className="flex flex-wrap items-center justify-between gap-2">
						<Text role="caption" tone="secondary">
							{germanCopy(
								"Archived files can be restored until they’re permanently deleted.",
								"Archivierte Dateien lassen sich wiederherstellen, bis sie endgültig gelöscht werden.",
							)}
						</Text>
						{archivedFolders.size > 0 && (
							<Button
								size="sm"
								variant="outline"
								disabled={fileActionsBusy}
								onClick={() => {
									selection.clear();
									setVisibleLimit(OUTPUT_LIBRARY_PAGE_SIZE);
									setShowArchivedFiles(!showArchivedFiles);
								}}
							>
								{showArchivedFiles
									? germanCopy(
											"Group by archived folder",
											"Nach archiviertem Ordner gruppieren",
										)
									: germanCopy(
											"Show individual files",
											"Einzelne Dateien anzeigen",
										)}
							</Button>
						)}
					</div>
				)}
				{showApps && apps.failed && (
					<LoadError
						title={
							apps.items.length
								? germanCopy(
										"Some apps could not be loaded",
										"Einige Apps konnten nicht geladen werden",
									)
								: germanCopy(
										"Apps are unavailable",
										"Apps sind nicht verfügbar",
									)
						}
						onRetry={apps.retry}
					/>
				)}
				{showApps && apps.truncated && (
					<Text role="label" tone="secondary">
						{germanCopy(
							"Showing apps from the loaded workspaces. Open a workspace to see its full library.",
							"Du siehst Apps aus den geladenen Arbeitsbereichen. Öffne einen Arbeitsbereich, um alle seine Apps zu sehen.",
						)}
					</Text>
				)}
				{searchFailed && (
					<LoadError
						title={germanCopy(
							"File search could not be completed",
							"Die Dateisuche konnte nicht abgeschlossen werden",
						)}
						error={remoteSearch.error}
						onRetry={() => remoteSearch.refetch()}
						retrying={remoteSearch.isFetching}
					/>
				)}
				{layout === "grid" && loading ? (
					<FileCardsLoading />
				) : (
					<ListState
						query={{ ...outputs, isPending: loading }}
						rows={6}
						label="files"
						isEmpty={
							visibleCount === 0 &&
							!(showApps && (apps.pending || apps.failed)) &&
							!searchFailed
						}
						empty={
							// What someone shared is a match too, and it is listed above.
							shared.items.length > 0 ? null : (
								<ListEmpty
									icon={<EmptyIcon size={20} />}
									title={
										hasFilters
											? germanCopy(
													"No matching files",
													"Keine passenden Dateien",
												)
											: kind === "archived"
												? germanCopy(
														"No archived files",
														"Keine archivierten Dateien",
													)
												: kind === "all"
													? germanCopy("No files yet", "Noch keine Dateien")
													: `No ${kindLabel(kind).toLowerCase()} yet`
									}
									description={
										hasFilters
											? germanCopy(
													"Try a different search or file filter.",
													"Versuche es mit einer anderen Suche oder einem anderen Dateifilter.",
												)
											: kind === "archived"
												? germanCopy(
														"Archived files you can access appear here.",
														"Hier erscheinen archivierte Dateien, auf die du Zugriff hast.",
													)
												: germanCopy(
														"Use New to create a file, or open a workspace to browse what’s there.",
														"Erstelle unter „Neu“ eine Datei oder öffne einen Arbeitsbereich, um vorhandene Dateien zu sehen.",
													)
									}
									action={
										hasFilters ? (
											<Button
												variant="outline"
												size="sm"
												onClick={() => {
													setVisibleLimit(OUTPUT_LIBRARY_PAGE_SIZE);
													setQuery("");
													setScope("all");
												}}
											>
												{germanCopy("Clear filters", "Filter zurücksetzen")}
											</Button>
										) : null
									}
								/>
							)
						}
					>
						{visibleCount > 0 ? (
							<LibraryItems layout={layout}>
								{displayedFolders.map((folder) => (
									<li key={folder.id} className="min-w-0">
										<Button
											variant="ghost"
											className="flex h-auto min-h-16 w-full justify-start gap-3 whitespace-normal px-3 py-2 text-left"
											aria-label={germanCopy(
												`Preview folder ${folder.path}`,
												`Vorschau für Ordner ${folder.path}`,
											)}
											onClick={() => {
												setArchivedFolder(folder);
												setFolderPreviewOpen(true);
											}}
										>
											<Folder size={20} className="shrink-0" aria-hidden />
											<span className="min-w-0 wrap-anywhere">
												<span className="block type-tedix-control">
													{folder.path}
												</span>
												<span className="block text-kumo-subtle type-tedix-caption">
													{folder.workspaceName} ·{" "}
													{germanCopy("Archived folder", "Archivierter Ordner")}
												</span>
											</span>
										</Button>
									</li>
								))}
								{displayedOutputs.map((item) => (
									<OutputCard
										key={item.output.id}
										item={item}
										layout={layout}
										selection={
											selecting
												? {
														checked:
															selection.ids?.has(item.output.id) ?? false,
														busy: fileActionsBusy,
														toggle: () => selection.toggle(item.output.id),
													}
												: undefined
										}
										onSelect={
											canEdit && !fileActionsBusy
												? () => selection.select([item])
												: undefined
										}
										affordance={affordanceOf(item)}
										onOpenStandalone={() => openStandaloneOutput(item)}
										onOpenReadOnly={() => openReadOnlyOutput(item)}
										onOpenWorkspace={() => openWorkspace(item)}
										onDuplicate={
											canEdit && !duplicate.isPending
												? () => duplicate.mutate(item.output)
												: undefined
										}
										onRename={(trigger) => {
											renameTrigger.current = trigger;
											rename.reset();
											setRenameTarget(item);
										}}
										onShare={(trigger) => {
											setShareTarget({ item, trigger });
											setShareOpen(true);
										}}
										onArchive={() => {
											if (!fileActionsBusy) archive.mutate(item.output);
										}}
										onRestore={() => restoreOutput(item.output.id)}
										restoreDisabled={isRestoring}
										onDelete={
											canDelete
												? () => {
														remove.reset();
														setDeleteDependents([]);
														setDeleteTarget(item);
													}
												: undefined
										}
									/>
								))}
								{displayedApps.map(({ gadget, workspace }) => (
									<li key={`app:${gadget.id}`} className="min-w-0">
										<WorkspaceAppCard
											workspaceId={workspace.id}
											workspaceName={workspace.name}
											gadget={gadget}
											selected={false}
											layout={layout}
										/>
									</li>
								))}
							</LibraryItems>
						) : null}
					</ListState>
				)}
				{visibleCount > OUTPUT_LIBRARY_PAGE_SIZE ? (
					<div
						className="flex min-h-11 items-center justify-between gap-3 border-kumo-hairline border-t pt-3"
						aria-live="polite"
					>
						<Text role="label" tone="secondary">
							Showing {displayedCount} of {visibleCount} items
						</Text>
						{hasMoreOutputs ? (
							<Button
								type="button"
								variant="outline"
								size="sm"
								onClick={() =>
									setVisibleLimit((limit) => limit + OUTPUT_LIBRARY_PAGE_SIZE)
								}
							>
								{germanCopy("Show more", "Mehr anzeigen")}
							</Button>
						) : null}
					</div>
				) : null}
				{truncated ? (
					<Text role="label" tone="secondary" className="text-center">
						{serverSearch
							? searchFailed
								? germanCopy(
										"Some matching files could not be loaded.",
										"Einige passende Dateien konnten nicht geladen werden.",
									)
								: germanCopy(
										"Loading more matching files…",
										"Weitere passende Dateien werden geladen …",
									)
							: germanCopy(
									"Only the 200 most recently updated files are listed. Search finds the others.",
									"Die Liste zeigt nur die 200 zuletzt aktualisierten Dateien. Über die Suche findest du die übrigen.",
								)}
					</Text>
				) : null}
			</ListLayout>
			<ArchivedFolderPreview
				folder={archivedFolder}
				open={folderPreviewOpen}
				onClose={() => setFolderPreviewOpen(false)}
				canRestore={canEdit}
				busy={fileActionsBusy}
			/>
			{move?.destination === "workspace" && (
				<MoveOutputDialog
					workspaceId={null}
					excludeWorkspaceIds={move.sourceIds}
					files={move.files}
					onClose={() => setMove(null)}
					onMoved={onMoved}
				/>
			)}
			{move?.destination === "folder" && (
				<MoveToFolderDialog
					workspaceId={move.sourceIds[0]!}
					currentFolder={move.currentFolder}
					folders={[]}
					files={move.files}
					onClose={() => setMove(null)}
					onMoved={onMoved}
				/>
			)}
			<RenameDialog
				item={renameTarget}
				busy={rename.isPending}
				finalFocus={() =>
					renameTrigger.current?.isConnected
						? renameTrigger.current
						: (searchInputRef.current ?? true)
				}
				onClose={() => setRenameTarget(null)}
				onSave={(title) =>
					renameTarget &&
					rename.mutate({ outputId: renameTarget.output.id, title })
				}
			/>
			<DeleteOutputDialog
				item={deleteTarget}
				dependents={deleteDependents}
				busy={remove.isPending}
				onClose={() => {
					setDeleteTarget(null);
					setDeleteDependents([]);
				}}
				onConfirm={() =>
					deleteTarget &&
					remove.mutate({
						outputId: deleteTarget.output.id,
						acknowledgeDependents:
							deleteDependents.length > 0
								? deleteDependents.map((dependent) => dependent.key)
								: undefined,
					})
				}
			/>
			{shareTarget ? (
				<ShareDialog
					outputId={shareTarget.item.output.id}
					outputKind={shareTarget.item.output.kind}
					currentRevisionId={shareTarget.item.output.currentRevisionId}
					resourceName={
						shareTarget.item.workspace
							? `${shareTarget.item.output.title} · ${shareTarget.item.workspace.name}`
							: shareTarget.item.output.title
					}
					finalFocus={shareTarget.trigger}
					open={shareOpen}
					onOpenChange={setShareOpen}
					onOpenChangeComplete={(open) => !open && setShareTarget(null)}
				/>
			) : null}
		</PageShell>
	);
}

// Read the focused row before React moves or removes its DOM node.
class FilesFocus extends Component<{
	page: RefObject<HTMLElement | null>;
	search: RefObject<HTMLInputElement | null>;
}> {
	getSnapshotBeforeUpdate() {
		const page = this.props.page.current;
		const focused = document.activeElement;
		if (!(focused instanceof HTMLElement) || !page?.contains(focused))
			return null;
		const link = focused
			.closest("li")
			?.querySelector<HTMLAnchorElement>(FILE_OPEN_LINK);
		if (!link) return null;
		const links = [...page.querySelectorAll<HTMLAnchorElement>(FILE_OPEN_LINK)];
		return { focused, links, index: links.indexOf(link) };
	}

	componentDidUpdate(
		_previous: Readonly<typeof this.props>,
		_state: unknown,
		snapshot: ReturnType<FilesFocus["getSnapshotBeforeUpdate"]>,
	) {
		if (!snapshot || document.activeElement !== document.body) return;
		const { focused, links, index } = snapshot;
		const remaining =
			this.props.page.current?.querySelectorAll<HTMLAnchorElement>(
				FILE_OPEN_LINK,
			);
		const next = focused.isConnected
			? focused
			: (links.slice(index).find((link) => link.isConnected) ??
				links
					.slice(0, index)
					.reverse()
					.find((link) => link.isConnected) ??
				(remaining?.length
					? remaining[Math.min(index, remaining.length - 1)]
					: null) ??
				this.props.search.current);
		next?.focus({ preventScroll: true });
	}

	render() {
		return null;
	}
}

function LibraryItems({
	layout,
	children,
}: {
	layout: Layout;
	children: ReactNode;
}) {
	return layout === "grid" ? (
		<ul className={GRID_CLASSES}>{children}</ul>
	) : (
		<Collection className={LIST_CLASSES}>{children}</Collection>
	);
}

/** Placeholder cards in the grid's shape, so files land where they load. */
function FileCardsLoading() {
	return (
		<div
			role="status"
			aria-busy="true"
			aria-label={germanCopy("Loading files", "Dateien werden geladen")}
		>
			<div className={GRID_CLASSES} aria-hidden>
				{Array.from({ length: 6 }, (_, index) => (
					<Skeleton key={index} className="h-72 rounded-xl" />
				))}
			</div>
		</div>
	);
}
