import { lazy, Suspense, useRef, useState } from "react";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Alert, AlertDescription } from "@/components/kumo/alert";
import { Text } from "@/components/kumo/text";
import { WorkspaceStoredAccounts } from "@/components/workspace-stored-accounts";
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
						<WorkspaceStoredAccounts />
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
export function missingWorkpieceCopy(doc: CanvasWorkpieceSelection): {
	title: string;
	description: string;
} {
	const noun =
		doc.type === "gadget"
			? "app"
			: doc.type === "repository"
				? "repository session"
				: "output";
	return {
		title: `This ${noun} is not in this workspace`,
		description: `Nothing here matches ${noun} ${doc.id}. It was deleted or archived, or it belongs to a different workspace than the link you followed.`,
	};
}
