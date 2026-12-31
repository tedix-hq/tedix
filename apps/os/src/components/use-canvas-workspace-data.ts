import {
	useWorkspaceEventStreamOpen,
	workspacePollMs,
} from "@/lib/workspace-event-stream";
import {
	workspaceOutputEditors,
	workspaceMediaFiles,
	workspaceUploadedFiles,
	workspaceAppTitles,
} from "@/lib/workspace-output-editors";
import {
	useMutation,
	useQueries,
	useQuery,
	type QueryClient,
} from "@tanstack/react-query";
import {
	useEffect,
	useMemo,
	type SetStateAction,
	type Dispatch,
	type RefObject,
} from "react";
import { useAppDrafts } from "@/components/use-app-drafts";
import { useAppEditTools } from "@/components/app-edit-webmcp-tools";
import { useWorkspaceWebMcpTools } from "@/components/workspace-webmcp-tools";
import { osApi } from "@/lib/api";
import {
	canvasGadgetsQueryOptions,
	canvasOutputLibraryQueryOptions,
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
	workspaceDetailQueryOptions,
	workspacePreferencesQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import {
	canvasGadgetDetailQueryOptions,
	appRuntimeCodeQueryOptions,
	workspaceOpenQueryOptions,
} from "@/lib/query-options/workspace-apps";
import { workItemDetailQueryOptions } from "@/lib/query-options/work";
import { canEditOutputs } from "@/lib/output-navigation";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { useWorkspaceTabDetails } from "@/lib/use-workspace-tab-details";
import { useLiveWorkspace } from "@/lib/use-live-workspace";
import { useWorkspaceRole } from "@/lib/workspace-view-only";
import type { UseNavigateResult } from "@tanstack/react-router";
import type {
	CanvasMobilePane,
	CanvasWorkpieceSelection,
	CanvasWorkpieceMode,
} from "@/lib/canvas-search";
import {
	deriveOpeningEditor,
	deriveRepositoryTitles,
	deriveSelectedAppCapabilities,
	deriveSelectedOutput,
	excludeMediaFileEditors,
	selectedWorkspaceAppId,
} from "./canvas-workspace-data-derivations";

export function useCanvasWorkspaceData({
	requestedWorkspaceId,
	queryClient,
	navigate,
	requestedPane,
	requestedDoc,
	requestedDocs,
	selectedDoc,
	setSelectedDoc,
	setMissingWorkpiece,
	setResourceRailOpen,
	setFocusMode,
	setMobilePane,
	openedDocs,
	cancelPendingClose,
	setWorkpieceMode,
	activeConversationId,
	setTransitionEnabled,
	selectionRequestRef,
	visitedWorkspaceRef,
	updateOpenedDocs,
}: {
	requestedWorkspaceId: string;
	queryClient: QueryClient;
	navigate: UseNavigateResult<"/workspace/$workspaceId">;
	requestedPane: CanvasMobilePane | undefined;
	requestedDoc: CanvasWorkpieceSelection | null;
	requestedDocs: CanvasWorkpieceSelection[];
	selectedDoc: CanvasWorkpieceSelection | null;
	setSelectedDoc: Dispatch<SetStateAction<CanvasWorkpieceSelection | null>>;
	setMissingWorkpiece: Dispatch<
		SetStateAction<{
			workspaceId: string;
			doc: CanvasWorkpieceSelection;
		} | null>
	>;
	setResourceRailOpen: Dispatch<SetStateAction<boolean>>;
	setFocusMode: Dispatch<SetStateAction<boolean>>;
	setMobilePane: Dispatch<SetStateAction<CanvasMobilePane>>;
	openedDocs: CanvasWorkpieceSelection[];
	cancelPendingClose: () => void;
	setWorkpieceMode: Dispatch<SetStateAction<CanvasWorkpieceMode>>;
	activeConversationId: string | null;
	setTransitionEnabled: Dispatch<SetStateAction<boolean>>;
	selectionRequestRef: RefObject<number>;
	visitedWorkspaceRef: RefObject<string | null>;
	updateOpenedDocs: (
		update: (current: CanvasWorkpieceSelection[]) => CanvasWorkpieceSelection[],
	) => void;
}) {
	const workspaceDetail = useQuery(
		workspaceDetailQueryOptions(requestedWorkspaceId),
	);
	const touchWorkspace = useMutation({
		mutationFn: (workspaceId: string) =>
			osApi.osWorkspaces.workspacePreferences.touch({ workspaceId }),
		onSuccess: ({ preference }) => {
			const { queryKey } = workspacePreferencesQueryOptions();
			const list = queryClient.getQueryState(queryKey);
			// A list started before this visit may still overwrite the new timestamp.
			if (list?.fetchStatus !== "idle" || !list.data) {
				return queryClient.invalidateQueries({ queryKey });
			}
			queryClient.setQueryData(queryKey, (previous) => {
				if (!previous) return previous;
				const current = previous.items.find(
					(item) => item.workspaceId === preference.workspaceId,
				);
				if (!current) return { items: [...previous.items, preference] };
				// A visit changes recency only. Preserve an optimistic pin or unpin.
				if (
					current.lastOpenedAt &&
					preference.lastOpenedAt &&
					current.lastOpenedAt >= preference.lastOpenedAt
				)
					return previous;
				return {
					items: previous.items.map((item) =>
						item === current
							? { ...preference, favorite: current.favorite }
							: item,
					),
				};
			});
		},
	});
	const selectedWorkspace =
		workspaceDetail.data?.workspace.status === "active"
			? workspaceDetail.data.workspace
			: undefined;
	const workspaceId = selectedWorkspace?.id ?? null;
	const operationalContext = useOsOperationalContext();
	const authority = operationalContext.data?.authority;
	const canReviewRepository =
		workspaceId !== null &&
		(authority?.role === "owner" || authority?.role === "admin") &&
		authority.permissions.includes("secrets:manage");
	const repositoryWorkIds = new Set(
		openedDocs.filter((doc) => doc.type === "repository").map((doc) => doc.id),
	);
	const repositoryWork = useQueries({
		queries: canReviewRepository
			? [...repositoryWorkIds].map(workItemDetailQueryOptions)
			: [],
	});
	const repositoryTitles = deriveRepositoryTitles(workspaceId, repositoryWork);
	const canAttachEditor = canEditOutputs(
		operationalContext.data?.authority.permissions,
	);
	const workspaceRole = useWorkspaceRole(workspaceId);
	const chatViewOnly = workspaceRole === "use";
	const canAuthorWorkspace = canAttachEditor && workspaceRole === "build";
	useLiveWorkspace(
		workspaceId,
		selectedDoc?.type === "repository" ? null : selectedDoc,
	);
	useWorkspaceWebMcpTools(
		workspaceId,
		selectedDoc?.type === "repository" ? null : selectedDoc,
	);
	useAppEditTools(workspaceId, activeConversationId);

	const recordWorkspaceVisit = (nextWorkspaceId: string) => {
		if (visitedWorkspaceRef.current === nextWorkspaceId) return;
		visitedWorkspaceRef.current = nextWorkspaceId;
		touchWorkspace.mutate(nextWorkspaceId);
	};

	const selectWorkspace = (nextWorkspaceId?: string) => {
		selectionRequestRef.current += 1;
		cancelPendingClose();
		setTransitionEnabled(false);
		setSelectedDoc(null);
		setMissingWorkpiece(null);
		updateOpenedDocs(() => []);
		setWorkpieceMode("workpiece");
		setFocusMode(false);
		setResourceRailOpen(false);
		setMobilePane("chat");
		if (nextWorkspaceId) recordWorkspaceVisit(nextWorkspaceId);
		if (!nextWorkspaceId) {
			void navigate({ to: "/workspaces" });
			return;
		}
		void navigate({
			to: "/workspace/$workspaceId",
			params: { workspaceId: nextWorkspaceId },
			search: {},
		});
	};

	useEffect(() => {
		if (workspaceId) recordWorkspaceVisit(workspaceId);
	}, [workspaceId]);

	// Archive can come from another session that shares no chat stream. The
	// workspace event stream reports it; without that stream, look again.
	const itemListRefresh = workspacePollMs(
		useWorkspaceEventStreamOpen(),
		openedDocs.some((doc) => doc.type !== "repository") ? 30_000 : false,
	);
	const gadgetPage = useQuery({
		...canvasGadgetsQueryOptions(workspaceId ?? ""),
		enabled: workspaceId !== null,
		refetchInterval: itemListRefresh,
	});
	const preferredAppId = gadgetPage.data?.defaultAppId ?? undefined;
	const outputPage = useQuery({
		...canvasOutputsQueryOptions(workspaceId ?? ""),
		enabled: workspaceId !== null,
		refetchInterval: itemListRefresh,
	});
	const libraryPage = useQuery({
		...canvasOutputLibraryQueryOptions(workspaceId ?? ""),
		enabled: workspaceId !== null,
	});
	// Only the workspace's own list knows which files are looks and templates.
	const libraryData = useMemo(() => {
		const saved = new Map(
			outputPage.data?.items.flatMap(({ id, savedAs }) =>
				savedAs ? [[id, savedAs] as const] : [],
			),
		);
		if (!libraryPage.data || !saved.size) return libraryPage.data;
		return {
			...libraryPage.data,
			items: libraryPage.data.items.map((item) => {
				const savedAs = saved.get(item.output.id);
				return savedAs
					? { ...item, output: { ...item.output, savedAs } }
					: item;
			}),
		};
	}, [libraryPage.data, outputPage.data]);
	const outputLibrary = { ...libraryPage, data: libraryData };
	const resources = useQuery({
		...workspaceResourcesQueryOptions(workspaceId ?? ""),
		enabled: workspaceId !== null,
	});
	const tabDetails = useWorkspaceTabDetails({
		workspaceId,
		docs: [
			...requestedDocs,
			...openedDocs,
			...(requestedDoc ? [requestedDoc] : []),
		],
		gadgetPage: gadgetPage.data,
		outputPage: outputPage.data,
		resources: resources.data?.items ?? [],
		refetchInterval: itemListRefresh,
	});
	const gadgets = { ...gadgetPage, data: tabDetails.gadgets };
	const outputs = { ...outputPage, data: tabDetails.outputs };
	const tabDetailsPending = tabDetails.pending;
	const documentsLoaded =
		gadgets.data !== undefined && outputs.data !== undefined;
	/*
	 * Doc, Sheet and Slides are edited only in their workspace gadget. Every
	 * way of opening an output (a URL, Resources, chat, the outputs panel)
	 * resolves through this map; an output without an editor opens read-only.
	 */
	const uploadedFiles = useMemo(
		() =>
			workspaceUploadedFiles(
				resources.data?.items ?? [],
				outputLibrary.data?.items,
			),
		[outputLibrary.data?.items, resources.data?.items],
	);
	const mediaFiles = useMemo(
		() => workspaceMediaFiles(uploadedFiles),
		[uploadedFiles],
	);
	const linkedOutputEditors = useMemo(
		() =>
			workspaceOutputEditors(
				resources.data?.items ?? [],
				gadgets.data?.items ?? [],
			),
		[gadgets.data?.items, resources.data?.items],
	);
	const outputEditors = useMemo(
		() => excludeMediaFileEditors(linkedOutputEditors, mediaFiles),
		[linkedOutputEditors, mediaFiles],
	);
	// A complete source list already says which files are images, video, audio
	// or PDF, so a file only waits for the library when that list was cut short.
	const outputEditorsReady =
		gadgets.data !== undefined &&
		(resources.data !== undefined || resources.isError) &&
		(resources.data?.truncated === false ||
			outputLibrary.data !== undefined ||
			outputLibrary.isError);
	// A linked item opens from these lists. Without them the stage says so.
	const failedLists = [gadgetPage, outputPage, resources].filter(
		(list) => list.isError && list.data === undefined,
	);
	const itemLoadError =
		requestedDoc !== null &&
		requestedDoc.type !== "repository" &&
		selectedDoc === null &&
		failedLists[0]
			? {
					error: failedLists[0].error,
					retry: () => {
						for (const list of failedLists) void list.refetch();
					},
				}
			: null;
	const selectedAppId = selectedWorkspaceAppId(selectedDoc);
	const appTitlesPending = resources.isPending || outputs.isPending;
	const namedApps = useMemo(
		() =>
			appTitlesPending
				? []
				: workspaceAppTitles(
						gadgets.data?.items ?? [],
						outputs.data?.items ?? [],
						linkedOutputEditors,
					),
		[
			appTitlesPending,
			gadgets.data?.items,
			outputs.data?.items,
			linkedOutputEditors,
		],
	);
	const selectedApp = namedApps.find((gadget) => gadget.id === selectedAppId);
	const { openingEditorId, openingOutputId, openingRevisionId } =
		deriveOpeningEditor(
			selectedDoc,
			selectedAppId,
			outputEditors,
			gadgets.data?.items,
		);
	useEffect(() => {
		if (!workspaceId || !openingEditorId || !openingRevisionId) return;
		// Load the listed revision while the panel checks the current one.
		// A newer revision from the detail read uses a different query key.
		void queryClient.prefetchQuery(
			appRuntimeCodeQueryOptions(
				workspaceId,
				openingEditorId,
				openingRevisionId,
			),
		);
		if (!openingOutputId) return;
		const file = outputDetailQueryOptions(openingOutputId);
		if (!queryClient.getQueryData(file.queryKey))
			void queryClient.prefetchQuery(file);
		void queryClient.prefetchQuery(
			workspaceOpenQueryOptions(workspaceId, openingEditorId),
		);
	}, [
		queryClient,
		workspaceId,
		openingEditorId,
		openingOutputId,
		openingRevisionId,
	]);
	const documentCount =
		(gadgets.data?.items.length ?? 0) + (outputs.data?.items.length ?? 0);
	// Arms AFTER the first paint of whatever the lists resolved to: a populated
	// workspace paints its split instantly, and a document-less one paints
	// chat-only instantly and then animates the stage in when the first
	// document arrives.
	useEffect(() => {
		if (documentsLoaded) setTransitionEnabled(true);
	}, [documentsLoaded]);
	const selectedGadgetDetail = useQuery({
		...canvasGadgetDetailQueryOptions(workspaceId ?? "", selectedAppId ?? ""),
		enabled: workspaceId !== null && selectedDoc?.type === "gadget",
	});
	const {
		selectedIsRuntimeApp,
		selectedHasOperations,
		selectedSavesAppState,
		selectedIsTasksApp,
	} = deriveSelectedAppCapabilities(
		selectedDoc,
		selectedGadgetDetail.data?.currentRevision?.manifest,
	);
	// A runtime app's open drafts add a Drafts view to the switcher.
	const selectedAppDrafts = useAppDrafts(
		workspaceId ?? "",
		selectedAppId ?? "",
		workspaceId !== null && selectedIsRuntimeApp,
	);
	const selectedDraftCount = selectedIsRuntimeApp
		? selectedAppDrafts.length
		: 0;
	// The Data tab, shown to an app's owner and builders: records it keeps
	// through its declared state and, for a runtime app, what its server.js
	// keeps with ctx.storage.kv. This is the same open read the app view makes.
	const selectedAppOpen = useQuery({
		...workspaceOpenQueryOptions(workspaceId ?? "", selectedAppId ?? ""),
		enabled:
			workspaceId !== null && (selectedSavesAppState || selectedIsRuntimeApp),
	});
	const selectedAppDataVisible =
		(selectedSavesAppState || selectedIsRuntimeApp) &&
		(selectedAppOpen.data?.isOwner === true ||
			selectedAppOpen.data?.role === "build");
	const selectedMediaKind =
		selectedDoc?.type === "output" ? mediaFiles.get(selectedDoc.id) : undefined;
	const { selectedOutput, selectedOutputKind } = deriveSelectedOutput(
		selectedDoc,
		outputs.data?.items,
		outputLibrary.data?.items,
	);

	return {
		workspaceDetail,
		selectedWorkspace,
		workspaceId,
		operationalContext,
		repositoryTitles,
		canAttachEditor,
		chatViewOnly,
		canAuthorWorkspace,
		selectWorkspace,
		preferredAppId,
		outputLibrary,
		resources,
		gadgets,
		outputs,
		tabDetailsPending,
		outsideWorkspaceOutputIds: tabDetails.outsideWorkspaceOutputIds,
		documentsLoaded,
		uploadedFiles,
		mediaFiles,
		linkedOutputEditors,
		outputEditors,
		outputEditorsReady,
		itemLoadError,
		namedApps,
		selectedApp,
		openingOutputId,
		documentCount,
		selectedGadgetDetail,
		selectedIsRuntimeApp,
		selectedHasOperations,
		selectedDraftCount,
		selectedSavesAppState,
		selectedIsTasksApp,
		selectedAppDataVisible,
		selectedMediaKind,
		selectedOutputKind,
		selectedOutput,
	};
}
