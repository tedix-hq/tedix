import { createFileRoute, redirect } from "@tanstack/react-router";
import { QueryObserver, useQuery } from "@tanstack/react-query";
import {
	canvasGadgetsQueryOptions,
	canvasOutputLibraryQueryOptions,
	canvasOutputsQueryOptions,
	workspaceDetailQueryOptions,
	workspaceResourcesQueryOptions,
} from "@/lib/query-options/workspaces";
import { osQuery } from "@/lib/os-query-options";
import { useDocumentTitle } from "@/lib/use-document-title";
import { lazy, Suspense } from "react";
import { resolveOsTenant } from "@/shared/os-tenant";
import { LoadError } from "@/components/kumo/alert";
import {
	sheetSourceLocation,
	sheetSourceSearch,
} from "@/lib/sheet-source-link";
import { WorkspaceAccessBoundary } from "@/components/workspace-access-boundary";
import { OsShell } from "@/components/os-shell";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { preloadable } from "@/lib/preloadable";
import { useMediaQuery } from "@/lib/use-media-query";
import {
	canvasDocFromSearch,
	validateWorkspaceSearch,
} from "@/lib/canvas-search";
import { prefetchWorkspaceItem } from "@/lib/workspace-route-loaders";
import { shouldRenderOrganizationLauncher } from "@/lib/os-layout-routing";
import { isUuidRouteParam, requireUuidRouteParam } from "@/lib/route-params";
import { CanvasPending } from "@/routes/-pending";
import {
	parseTediChatConversationId,
	tediChatConversationId,
} from "@/lib/chat-tedi-conversations";
import { useMovedChat } from "@/lib/use-moved-chat";

declare const __LOCAL_FIRST_RUN_ENABLED__: boolean;

const CanvasPage = preloadable(() =>
	import("@/components/canvas-page").then((m) => m.CanvasPage),
);
const PhoneWorkspaceChat = preloadable(() =>
	import("@/components/phone-workspace-chat").then((m) => m.PhoneWorkspaceChat),
);
const WorkspaceFilePreview = lazy(async () => ({
	default: (await import("@/components/workspace-file-preview"))
		.WorkspaceFilePreview,
}));

export const Route = createFileRoute(
	"/_session/_chrome-free/workspace_/$workspaceId",
)({
	validateSearch: validateWorkspaceSearch,
	loaderDeps: ({ search }) => ({
		phoneChat:
			search.pane === "chat" &&
			search.workpiece === undefined &&
			window.matchMedia("(max-width: 959px)").matches,
	}),
	beforeLoad: ({ cause, context, params, search }) => {
		const tenant = resolveOsTenant(window.location.hostname);
		if (shouldRenderOrganizationLauncher(tenant, __LOCAL_FIRST_RUN_ENABLED__)) {
			throw redirect({ to: "/account/organizations" });
		}
		const { workspaceId } = params;
		if (!isUuidRouteParam(workspaceId)) return;
		// The chat connects when the link is pointed at, or else at the click. The
		// server checks access before it sends anything, and an unused one closes.
		if (cause !== "stay" && !search.workpiece) {
			void import("@/lib/workspace-chat-early")
				.then((chat) =>
					chat.openWorkspaceChatEarly(workspaceId, search.conversation ?? null),
				)
				.catch(() => undefined);
		}
		if (cause === "stay") return;
		prefetchWorkspaceItem(
			context.queryClient,
			workspaceId,
			canvasDocFromSearch(search.workpiece),
			cause === "enter",
		);
		if (cause !== "enter") return;
		// The page also waits for the access check. It starts at the click, not
		// after the page's code has loaded and drawn.
		void context.queryClient.prefetchQuery(
			osQuery.osCollaborators.access.queryOptions({
				input: { workspaceId },
				staleTime: 0,
				retry: false,
			}),
		);
	},
	loader: ({ context, deps, params }) => {
		const workspaceId = requireUuidRouteParam(params.workspaceId);
		if (deps.phoneChat) {
			void PhoneWorkspaceChat.preload().catch(() => undefined);
			return;
		}
		const { queryClient } = context;
		// Fetch code and initial data while the route verifies access. Only the
		// access boundary can mount the workspace.
		void CanvasPage.preload().catch(() => undefined);
		// The header of the page being left reads these details too. Without a
		// reader of its own, this read is cancelled when that header goes, and
		// the workspace waits for a second one.
		const details = workspaceDetailQueryOptions(workspaceId);
		const release = new QueryObserver(queryClient, details).subscribe(
			() => undefined,
		);
		void queryClient.prefetchQuery(details).finally(release);
		void queryClient.prefetchQuery(canvasGadgetsQueryOptions(workspaceId));
		void queryClient.prefetchQuery(canvasOutputsQueryOptions(workspaceId));
		void queryClient.prefetchQuery(
			canvasOutputLibraryQueryOptions(workspaceId),
		);
		void queryClient.prefetchQuery(workspaceResourcesQueryOptions(workspaceId));
	},
	component: WorkspaceRoute,
	pendingComponent: CanvasPending,
});

// The shell stays outside the search-reading content, so opening a file (a
// search change) re-renders the workspace and not the whole OS shell.
function WorkspaceRoute() {
	return <OsShell workspaceContent={<WorkspaceContent />} />;
}

function WorkspaceContent() {
	const { workspaceId } = Route.useParams();
	const { data } = useQuery(workspaceDetailQueryOptions(workspaceId));
	useDocumentTitle(data?.workspace.name ?? "Workspace");
	const search = Route.useSearch();
	const navigate = Route.useNavigate();
	useMovedChat(
		search.conversation
			? parseTediChatConversationId(
					tediChatConversationId(workspaceId, search.conversation),
				)
			: null,
		({ workspaceId: movedTo, conversationId }) =>
			void navigate({
				params: { workspaceId: movedTo },
				search: {
					pane: "chat",
					conversation: conversationId,
					chatApproval: search.chatApproval,
				},
				replace: true,
			}),
	);
	const [resourceId, seq] = search.chatFile?.split(":") ?? [];
	const file =
		resourceId && seq && search.conversation
			? {
					resourceId,
					chat: { conversationId: search.conversation, seq: Number(seq) },
				}
			: null;
	const source = sheetSourceSearch(search)?.locator;
	const invalidSource = search.sourceVersion !== undefined && !source;
	const narrow = useMediaQuery("(max-width: 959px)");
	const phoneChat = narrow && search.pane === "chat" && !search.workpiece;
	const updateConversation = (conversation: string | null) =>
		void navigate({
			search: (previous) => ({
				...previous,
				conversation: conversation ?? undefined,
				chatFile: undefined,
				sourceVersion: undefined,
				sourceLocation: undefined,
				page: undefined,
				chatApproval: undefined,
				chatDetails: undefined,
				pane: "chat",
			}),
		});
	return (
		<WorkspaceAccessBoundary workspaceId={workspaceId}>
			{phoneChat ? (
				<Suspense fallback={<CanvasPending embedded />}>
					<PhoneWorkspaceChat
						conversationId={search.conversation ?? null}
						chatApproval={search.chatApproval}
						onDismissLinkedDetails={
							search.chatDetails
								? () =>
										void navigate({
											search: (previous) => ({
												...previous,
												chatDetails: undefined,
											}),
											replace: true,
										})
								: undefined
						}
						onConversationChange={updateConversation}
						onOpenAgents={() =>
							void navigate({
								search: (previous) => ({ ...previous, pane: "agents" }),
							})
						}
						onOpenFiles={() =>
							void navigate({
								search: (previous) => ({ ...previous, pane: "files" }),
							})
						}
						onOpenWorkspace={() =>
							void navigate({
								search: (previous) => ({
									...previous,
									pane: "resources",
								}),
							})
						}
						workspaceId={workspaceId}
					/>
				</Suspense>
			) : (
				<Suspense fallback={<CanvasPending embedded />}>
					<CanvasPage workspaceId={workspaceId} />
				</Suspense>
			)}
			<Dialog
				open={file !== null}
				onOpenChange={(open) => {
					if (!open)
						void navigate({
							replace: true,
							search: (previous) => ({
								...previous,
								chatFile: undefined,
								sourceVersion: undefined,
								sourceLocation: undefined,
								page: undefined,
							}),
						});
				}}
			>
				<DialogContent size="xl">
					<DialogHeader>
						<DialogTitle>
							{source
								? `Version 1 · ${sheetSourceLocation(source)}`
								: invalidSource
									? "Original source"
									: search.page
										? `Page ${search.page}`
										: "Screenshot"}
						</DialogTitle>
					</DialogHeader>
					{invalidSource && (
						<LoadError
							title="This source could not be opened"
							help="The file version or passage is invalid."
						/>
					)}
					{file && !invalidSource && (
						<Suspense fallback={<CanvasPending embedded />}>
							<WorkspaceFilePreview
								workspaceId={workspaceId}
								resourceId={file.resourceId}
								chat={file.chat}
								page={search.page}
								sourceLocator={source}
							/>
						</Suspense>
					)}
				</DialogContent>
			</Dialog>
		</WorkspaceAccessBoundary>
	);
}
