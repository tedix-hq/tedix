import { lazy, Suspense, useRef, useState } from "react";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Text } from "@/components/kumo/text";
import { StoredAccounts } from "@/components/stored-accounts";
import type {
	CanvasDocSelection,
	CanvasWorkpieceSelection,
} from "@/lib/canvas-search";

const WorkspaceResourcesPanel = lazy(async () => ({
	default: (await import("@/components/workspace-resources-panel"))
		.WorkspaceResourcesPanel,
}));
const WorkspaceAppConnections = lazy(async () => ({
	default: (await import("@/components/workspace-app-connections"))
		.WorkspaceAppConnections,
}));

/**
 * Explain the authority boundary behind the Workspace Connections tab.
 * Gadgets may call tools, while outputs are inert revisioned artifacts. Neither
 * owns a credential: the MCP gateway resolves the active user/tedi grant,
 * policy, and explicit resource arguments for each tool call.
 */
function workspaceConnectionContext(
	documentType: CanvasDocSelection["type"] | null,
): string {
	if (documentType === null) {
		return "Connect an app, then attach the resources this workspace needs. Tedis can use them only with the required permissions and approvals.";
	}
	return documentType === "gadget"
		? "Connect an app, then attach the resources this workspace needs. This workspace app can use them only with the required permissions and approvals."
		: "This document does not access connected apps itself. Tedis need the required permissions to read its sources or update it.";
}

/**
 * Attach resources and manage connected apps for a workspace. The document
 * Connections tab and the Resources pane's "Add source" dialog both render it,
 * so the two entry points share one flow.
 */
export function WorkspaceConnectionsBody({
	workspaceId,
	documentType,
	gadgetId,
}: {
	workspaceId: string;
	documentType: CanvasDocSelection["type"] | null;
	/** The open app, whose declared resources lead the tab. */
	gadgetId?: string;
}) {
	const [appsOpen, setAppsOpen] = useState(false);
	const appsRef = useRef<HTMLDivElement>(null);
	const openConnectedApps = () => {
		setAppsOpen(true);
		// After the list has opened, so there is room to scroll it into view.
		requestAnimationFrame(() =>
			appsRef.current?.scrollIntoView?.({ block: "start", behavior: "smooth" }),
		);
	};
	return (
		<>
			{gadgetId ? (
				<Suspense fallback={null}>
					<WorkspaceAppConnections
						workspaceId={workspaceId}
						gadgetId={gadgetId}
						onConnect={openConnectedApps}
					/>
				</Suspense>
			) : null}
			<WorkspaceResourcesPanel workspaceId={workspaceId} />
			<div ref={appsRef} className="canvas-account-connections">
				<Collapsible open={appsOpen} onOpenChange={setAppsOpen}>
					<CollapsibleDefaultTrigger>
						Manage connected apps
					</CollapsibleDefaultTrigger>
					<CollapsibleDefaultContent>
						<Text as="p" role="body" tone="secondary">
							Connect an app here, then attach the resources you need above.
						</Text>
						<Alert variant="info">
							<AlertDescription>
								{workspaceConnectionContext(documentType)}
							</AlertDescription>
						</Alert>
						<StoredAccounts />
					</CollapsibleDefaultContent>
				</Collapsible>
			</div>
		</>
	);
}

/**
 * A `?workpiece=` param that parses but resolves to nothing in this workspace
 * is a different fact from "nothing selected yet", and the difference is the
 * whole reason a shared link is worth debugging: the target was deleted,
 * archived, or lives in another workspace. Saying "Pick a document" there
 * renders a populated project as an empty one.
 */
export function missingWorkpieceCopy({
	doc,
	reason,
}: {
	doc: CanvasWorkpieceSelection;
	reason?: import("@/lib/use-workspace-tab-details").OutputLinkFailure;
}): {
	title: string;
	description: string;
} {
	if (reason === "moved")
		return {
			title: "This file has moved",
			description:
				"It is no longer in this workspace. Find it in All files or ask for a new link.",
		};
	if (reason === "no-access")
		return {
			title: "You don’t have access to this file",
			description: "Ask the person who sent the link to check your access.",
		};
	if (reason === "missing")
		return {
			title: "File not found",
			description:
				"The file may have been removed, or the link may no longer be accessible to you. Ask the person who sent it to check the link.",
		};
	const noun =
		doc.type === "gadget"
			? "app"
			: doc.type === "repository"
				? "repository session"
				: "file";
	return {
		title: `This ${noun} is not in this workspace`,
		description:
			"It may have been deleted, archived or moved to another workspace. Pick another one from Files, or ask the person who sent the link for a new one.",
	};
}
