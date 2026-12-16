import { createFileRoute, redirect } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { workspaceDetailQueryOptions } from "@/lib/query-options/workspaces";
import { useDocumentTitle } from "@/lib/use-document-title";
import { lazy, Suspense } from "react";
import { resolveOsTenant } from "@/shared/os-tenant";
import { WorkspaceAccessBoundary } from "@/components/workspace-access-boundary";
import { OsShell } from "@/components/os-shell";
import { PhoneWorkspaceChat } from "@/components/phone-workspace-chat";
import {
	Dialog,
	DialogContent,
	DialogHeader,
	DialogTitle,
} from "@/components/kumo/dialog";
import { useMediaQuery } from "@/lib/use-media-query";
import { validateWorkspaceSearch } from "@/lib/canvas-search";
import { shouldRenderOrganizationLauncher } from "@/lib/os-layout-routing";
import { requireUuidRouteParam } from "@/lib/route-params";
import { CanvasPending } from "@/routes/-pending";
import { osApi } from "@/lib/api";
import {
	parseTediChatConversationId,
	tediChatConversationId,
} from "@/lib/chat-tedi-conversations";

declare const __LOCAL_FIRST_RUN_ENABLED__: boolean;

const CanvasPage = lazy(async () => ({
	default: (await import("@/components/canvas-page")).CanvasPage,
}));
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
	beforeLoad: async ({ params, search }) => {
		const tenant = resolveOsTenant(window.location.hostname);
		if (shouldRenderOrganizationLauncher(tenant, __LOCAL_FIRST_RUN_ENABLED__)) {
			throw redirect({ to: "/account/organizations" });
		}
		if (!search.conversation) return;
		const address = parseTediChatConversationId(
			tediChatConversationId(params.workspaceId, search.conversation),
		);
		if (!address) return;
		const { destination } =
			await osApi.osWorkspaces.conversations.redirect(address);
		if (destination) {
			throw redirect({
				to: "/workspace/$workspaceId",
				params: { workspaceId: destination.workspaceId },
				search: { pane: "chat", conversation: destination.conversationId },
				replace: true,
			});
		}
	},
	loader: async ({ context, deps, params }) => {
		const workspaceId = requireUuidRouteParam(params.workspaceId);
		if (deps.phoneChat) return;
		return import("@/lib/workspace-route-loaders").then(
			({ prefetchCanvasRoute }) =>
				prefetchCanvasRoute(context.queryClient, workspaceId),
		);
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
	const [resourceId, seq] = search.chatFile?.split(":") ?? [];
	const screenshot =
		resourceId && seq && search.conversation
			? {
					resourceId,
					chat: { conversationId: search.conversation, seq: Number(seq) },
				}
			: null;
	const narrow = useMediaQuery("(max-width: 959px)");
	const phoneChat = narrow && search.pane === "chat" && !search.workpiece;
	const updateConversation = (conversation: string | null) =>
		void navigate({
			search: (previous) => ({
				...previous,
				conversation: conversation ?? undefined,
				chatFile: undefined,
				pane: "chat",
			}),
		});
	return (
		<WorkspaceAccessBoundary workspaceId={workspaceId}>
			{phoneChat ? (
				<PhoneWorkspaceChat
					conversationId={search.conversation ?? null}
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
			) : (
				<Suspense fallback={<CanvasPending embedded />}>
					<CanvasPage workspaceId={workspaceId} />
				</Suspense>
			)}
			<Dialog
				open={screenshot !== null}
				onOpenChange={(open) => {
					if (!open)
						void navigate({
							replace: true,
							search: (previous) => ({ ...previous, chatFile: undefined }),
						});
				}}
			>
				<DialogContent size="xl">
					<DialogHeader>
						<DialogTitle>Screenshot</DialogTitle>
					</DialogHeader>
					{screenshot && (
						<Suspense fallback={<CanvasPending embedded />}>
							<WorkspaceFilePreview
								workspaceId={workspaceId}
								resourceId={screenshot.resourceId}
								chat={screenshot.chat}
							/>
						</Suspense>
					)}
				</DialogContent>
			</Dialog>
		</WorkspaceAccessBoundary>
	);
}
