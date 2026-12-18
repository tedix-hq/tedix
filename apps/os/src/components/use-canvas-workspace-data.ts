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
import { useAppDrafts } from "@/components/app-runtime-drafts";
import { isAppRuntimeManifest } from "@tedix/api-contract/utils/app-runtime";
import {
	GADGET_STATE_READ,
	GADGET_STATE_WRITE,
} from "@tedix/api-contract/schemas/os-gadget-state";
import { useAppEditTools } from "@/components/app-edit-webmcp-tools";
import { useWorkspaceWebMcpTools } from "@/components/workspace-webmcp-tools";
import { osApi } from "@/lib/api";
import {
	activeWorkspacesQueryOptions,
	canvasGadgetsQueryOptions,
	canvasOutputLibraryQueryOptions,
	canvasOutputsQueryOptions,
	outputDetailQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import {
	canvasGadgetDetailQueryOptions,
	appRuntimeCodeQueryOptions,
	workspaceOpenQueryOptions,
} from "@/lib/query-options/workspace-apps";
import { osQueryKeys } from "@/lib/os-query-options";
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
	const workspaces = useQuery(activeWorkspacesQueryOptions());
	const touchWorkspace = useMutation({
		mutationFn: (workspaceId: string) =>
			osApi.osWorkspaces.workspacePreferences.touch({ workspaceId }),
		onSuccess: () =>
			queryClient.invalidateQueries({
				queryKey: osQueryKeys.workspacePreferences(),
			}),
	});
	const selectedWorkspace = workspaces.data?.items.find(
		(workspace) => workspace.id === requestedWorkspaceId,
	);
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
	const repositoryTitles = new Map<string, string>();
	for (const query of repositoryWork) {
		if (query.isSuccess) {
			const work = query.data.workItem;
			if (work.provenance?.workspaceId === workspaceId) {
				repositoryTitles.set(work.id, work.title);
			}
		}
	}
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

	// An explicit workspace route is authoritative. Do not replace it with the
	// directory or another workspace while a just-created workspace catches up
	// with a stale directory response.
	useEffect(() => {
		if (!workspaces.data) return;
		if (workspaceId === requestedWorkspaceId) return;
		if (!workspaceId) return;
		void navigate({
			to: "/workspace/$workspaceId",
			params: { workspaceId },
			search: {},
			replace: true,
		});
	}, [navigate, requestedWorkspaceId, workspaceId, workspaces.data]);

	useEffect(() => {
		if (workspaceId) recordWorkspaceVisit(workspaceId);
	}, [workspaceId]);

	// Archive can come from another session that shares no chat stream.
	const itemListRefresh = openedDocs.some((doc) => doc.type !== "repository")
		? 30_000
		: false;
	const gadgetPage = useQuery({
		...canvasGadgetsQueryOptions(workspaceId ?? ""),
		enabled: workspaceId !== null,
		refetchInterval: itemListRefresh,
	});
	const appNavigation = useQueries({
		queries:
			(gadgetPage.data?.items.length ?? 0) > 0
				? gadgetPage.data!.items.map((app) => ({
						...canvasGadgetDetailQueryOptions(workspaceId ?? "", app.id),
						enabled:
							workspaceId !== null &&
							!requestedDoc &&
							requestedPane === undefined,
					}))
				: [],
	});
	const preferredAppId = appNavigation.find(
		(app) => app.data?.currentRevision?.manifest.navigation?.workspaceDefault,
	)?.data?.gadget.id;
	const appNavigationPending = appNavigation.some(
		(app) => app.isPending && app.fetchStatus !== "idle",
	);
	const outputPage = useQuery({
		...canvasOutputsQueryOptions(workspaceId ?? ""),
		enabled: workspaceId !== null,
		refetchInterval: itemListRefresh,
	});
	const outputLibrary = useQuery({
		...canvasOutputLibraryQueryOptions(workspaceId ?? ""),
		enabled: workspaceId !== null,
	});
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
	const outputEditors = useMemo(() => {
		const editors = new Map(linkedOutputEditors);
		for (const id of mediaFiles.keys()) editors.delete(id);
		return editors;
	}, [linkedOutputEditors, mediaFiles]);
	const outputEditorsReady =
		gadgets.data !== undefined &&
		(resources.data !== undefined || resources.isError) &&
		(outputLibrary.data !== undefined || outputLibrary.isError);
	const selectedAppId =
		selectedDoc?.type === "gadget"
			? selectedDoc.id
			: selectedDoc?.type === "output"
				? selectedDoc.linkedGadgetId
				: undefined;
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
	const openingEditorId =
		selectedDoc?.type === "output"
			? outputEditors.get(selectedDoc.id)
			: selectedAppId;
	const openingOutputId = [...outputEditors].find(
		([, editor]) => editor === openingEditorId,
	)?.[0];
	const openingRevisionId = gadgets.data?.items.find(
		(item) => item.id === openingEditorId,
	)?.currentRevisionId;
	useEffect(() => {
		if (
			!workspaceId ||
			!openingEditorId ||
			!openingOutputId ||
			!openingRevisionId
		)
			return;
		// Deep links and file-list selections both load data while the panel loads.
		const file = outputDetailQueryOptions(openingOutputId);
		if (!queryClient.getQueryData(file.queryKey))
			void queryClient.prefetchQuery(file);
		void queryClient.prefetchQuery(
			appRuntimeCodeQueryOptions(
				workspaceId,
				openingEditorId,
				openingRevisionId,
			),
		);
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
	// A runtime app's open drafts add a Drafts view to the switcher.
	const selectedGadgetDetail = useQuery({
		...canvasGadgetDetailQueryOptions(workspaceId ?? "", selectedAppId ?? ""),
		enabled: workspaceId !== null && selectedDoc?.type === "gadget",
	});
	const selectedIsRuntimeApp =
		selectedDoc?.type === "gadget" &&
		isAppRuntimeManifest(
			selectedGadgetDetail.data?.currentRevision?.manifest ?? null,
		);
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
	const selectedSavesAppState =
		selectedDoc?.type === "gadget" &&
		(selectedGadgetDetail.data?.currentRevision?.manifest.capabilities.some(
			(capability) =>
				capability === GADGET_STATE_READ || capability === GADGET_STATE_WRITE,
		) ??
			false);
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
	const selectedOutputKind =
		selectedDoc?.type === "output"
			? (outputs.data?.items.find((output) => output.id === selectedDoc.id)
					?.kind ??
				outputLibrary.data?.items.find(
					(item) => item.output.id === selectedDoc.id,
				)?.output.kind)
			: null;
	const selectedOutput =
		selectedDoc?.type === "output"
			? (outputs.data?.items.find((output) => output.id === selectedDoc.id) ??
				outputLibrary.data?.items.find(
					(item) => item.output.id === selectedDoc.id,
				)?.output)
			: null;

	return {
		workspaces,
		selectedWorkspace,
		workspaceId,
		operationalContext,
		repositoryTitles,
		canAttachEditor,
		chatViewOnly,
		canAuthorWorkspace,
		selectWorkspace,
		preferredAppId,
		appNavigationPending,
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
		namedApps,
		selectedApp,
		openingOutputId,
		documentCount,
		selectedGadgetDetail,
		selectedIsRuntimeApp,
		selectedDraftCount,
		selectedSavesAppState,
		selectedAppDataVisible,
		selectedMediaKind,
		selectedOutputKind,
		selectedOutput,
	};
}
