import type { ParsedLocation } from "@tanstack/react-router";
import type { resolveOsTenant } from "@/shared/os-tenant";
import { isUuidRouteParam } from "@/lib/route-params";

declare module "@tanstack/react-router" {
	interface HistoryState {
		templateReturnWorkspaceId?: string;
	}
}

/** The workspace and Settings mount separate shells. Carry only the ID across. */
export function workspaceTemplateReturnHref({
	pathname,
	search,
	state,
}: Pick<
	ParsedLocation<Record<string, unknown>>,
	"pathname" | "search" | "state"
>): string | undefined {
	const workspaceId = state.templateReturnWorkspaceId;
	if (
		pathname === "/blueprints" &&
		search.view === "explore" &&
		isUuidRouteParam(workspaceId)
	)
		return `/workspace/${workspaceId}?pane=files`;
}

export function shouldRenderOrganizationLauncher(
	tenant: ReturnType<typeof resolveOsTenant>,
	localFirstRunEnabled: boolean,
): boolean {
	return (
		tenant.kind === "launcher" ||
		(localFirstRunEnabled && tenant.kind === "local" && tenant.slug === null)
	);
}

/** A selected Workspace owns a full-width workbench instead of the library shell. */
export function shouldUseWorkspaceWorkbench(pathname: string): boolean {
	return pathname.startsWith("/workspace/");
}
