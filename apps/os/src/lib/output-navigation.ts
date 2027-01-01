import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import { canvasDocKey, type CanvasSearch } from "@/lib/canvas-search";

const OUTPUT_ROUTE_PATTERN =
	/^\/outputs\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:[?#].*)?$/i;
const OUTPUT_ROUTE_IN_TEXT_PATTERN =
	/\]\(\/outputs\/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})(?:[?#][^)]*)?\)/gi;

/** The output id of a same-origin `/outputs/<uuid>` route, or null. */
export function outputIdFromHref(
	href: string | null | undefined,
): string | null {
	return href?.match(OUTPUT_ROUTE_PATTERN)?.[1] ?? null;
}

/** A PDF page from a `page` search value, or undefined when it is not one. */
export function pdfPageFromSearch(value: unknown): number | undefined {
	const page = Number(value);
	return Number.isInteger(page) && page >= 1 && page <= 99_999
		? page
		: undefined;
}

/** The page an `/outputs/<uuid>?page=12` link opens its PDF at. */
export function pdfPageFromHref(href: string): number | undefined {
	return pdfPageFromSearch(
		URL.parse(href, "https://os.invalid")?.searchParams.get("page") ??
			undefined,
	);
}

/**
 * Output ids linked as Markdown `[label](/outputs/<uuid>)` from assistant
 * messages, in message order.
 */
export function assistantLinkedOutputIds(
	messages: readonly { role: string; content: string }[],
): string[] {
	const ids = new Set<string>();
	for (const message of messages) {
		if (message.role !== "assistant") continue;
		for (const match of message.content.matchAll(
			OUTPUT_ROUTE_IN_TEXT_PATTERN,
		)) {
			if (match[1]) ids.add(match[1]);
		}
	}
	return [...ids];
}

export type OutputNavigationTarget =
	| {
			kind: "workspace";
			workspaceId: string;
			search: CanvasSearch;
	  }
	| { kind: "standalone"; outputId: string };

/**
 * Open outputs in their active workspace. Outputs without an active workspace
 * retain their standalone detail route.
 */
export function primaryOutputNavigationTarget(
	output: Pick<OsOutput, "id" | "workspaceId">,
	activeWorkspaceIds: ReadonlySet<string>,
): OutputNavigationTarget {
	if (output.workspaceId && activeWorkspaceIds.has(output.workspaceId)) {
		return {
			kind: "workspace",
			workspaceId: output.workspaceId,
			search: {
				workpiece: canvasDocKey({ type: "output", id: output.id }),
				pane: "workpiece",
			},
		};
	}
	return { kind: "standalone", outputId: output.id };
}

/** Whether these permissions may open a file in its workspace editor. */
export function canEditOutputs(
	permissions: readonly string[] | undefined,
): boolean {
	return (permissions ?? []).includes("os:author");
}

/** `/outputs/<id>` search that shows the saved file without opening its editor. */
export const READ_ONLY_OUTPUT_VIEW = "read" as const;

export type OutputOpenAffordance = {
	target: OutputNavigationTarget;
	/** Visible text of the card's primary button. */
	openLabel: "Open" | "Edit" | "View";
	cardLabel: string;
	menuLabel: string;
	/**
	 * Label of the read-only view at `/outputs/<id>?view=read`, offered for
	 * Slides whose primary destination is the workspace editor.
	 */
	readOnlyLabel: string | null;
};

/**
 * Derive card and menu labels from the navigation target so their wording
 * matches the destination. Slides in an active workspace say Edit only to
 * someone who may edit them, and always offer a read-only view. Standalone
 * Slides open only the read-only view, so they say View read-only.
 */
export function outputOpenAffordance(
	item: Pick<OsOutputLibraryItem, "output" | "workspace">,
	options: { canEdit?: boolean } = {},
): OutputOpenAffordance {
	const target = primaryOutputNavigationTarget(
		item.output,
		new Set(
			item.output.status !== "archived" && item.workspace?.status === "active"
				? [item.workspace.id]
				: [],
		),
	);
	const { title } = item.output;
	const slides = item.output.kind === "presentation";
	if (target.kind === "standalone")
		return slides
			? {
					target,
					openLabel: "View",
					cardLabel: `View ${title} read-only`,
					menuLabel: "View read-only",
					readOnlyLabel: null,
				}
			: {
					target,
					openLabel: "Open",
					cardLabel: `Open ${title}`,
					menuLabel: "Open output",
					readOnlyLabel: null,
				};
	const openLabel = slides && options.canEdit ? "Edit" : "Open";
	return {
		target,
		openLabel,
		cardLabel: `${openLabel} ${title} in ${item.workspace?.name ?? "its workspace"}`,
		menuLabel: `${openLabel} in workspace`,
		readOnlyLabel: slides ? "View read-only" : null,
	};
}
