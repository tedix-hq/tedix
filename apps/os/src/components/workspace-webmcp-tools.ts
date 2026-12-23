import { useRef } from "react";
import type { CanvasDocSelection } from "@/lib/canvas-search";
import { useWebMcpTools } from "@/lib/webmcp/use-webmcp-tools";
import { buildWorkspaceWebMcpTools } from "./workspace-webmcp-tool-builders";

/**
 * Register the workspace-bound tools for as long as this workbench is open.
 * The selection rides a ref read at execute time, so switching workpiece tabs
 * never re-registers the scope; switching workspaces replaces it.
 */
export function useWorkspaceWebMcpTools(
	workspaceId: string | null,
	selectedDoc: CanvasDocSelection | null,
): void {
	const selectionRef = useRef(selectedDoc);
	selectionRef.current = selectedDoc;
	useWebMcpTools(
		workspaceId ? `workspace:${workspaceId}` : "workspace:pending",
		() =>
			workspaceId
				? buildWorkspaceWebMcpTools(workspaceId, () => selectionRef.current)
				: [],
		[workspaceId],
	);
}
