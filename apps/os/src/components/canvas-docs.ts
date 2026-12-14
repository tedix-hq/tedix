import type {
	OsGadget,
	OsGadgetManifest,
} from "@tedix/api-contract/schemas/os-gadgets";
import { isCancelledError, useQueryClient } from "@tanstack/react-query";
import {
	canvasDocKey,
	type CanvasDocSelection,
	type CanvasWorkpieceSelection,
} from "@/lib/canvas-search";
import { canvasGadgetDetailQueryOptions } from "@/lib/query-options/workspace-apps";
import { outputIdFromHref } from "@/lib/output-navigation";

export function nextCanvasDocAfterClose(
	opened: readonly CanvasWorkpieceSelection[],
	closing: string | ReadonlySet<string>,
	selectedKey: string | null,
): CanvasWorkpieceSelection | null {
	const isClosing = (key: string) =>
		typeof closing === "string" ? key === closing : closing.has(key);
	if (!selectedKey || !isClosing(selectedKey)) {
		return opened.find((doc) => canvasDocKey(doc) === selectedKey) ?? null;
	}
	const closingIndex = opened.findIndex(
		(doc) => canvasDocKey(doc) === selectedKey,
	);
	const stays = (doc: CanvasWorkpieceSelection) =>
		!isClosing(canvasDocKey(doc));
	return (
		opened.slice(Math.max(0, closingIndex)).find(stays) ??
		opened.findLast(stays) ??
		null
	);
}

/**
 * The app a populated Workspace opens on when its URL carries no explicit
 * choice: only an app whose manifest sets `navigation.workspaceDefault`.
 * Without one the Workspace opens on its Overview, which shows every app,
 * skill and file; a recently edited file or an editor app is not a front door.
 */
export function primaryCanvasDoc(
	gadgets: readonly Pick<OsGadget, "id">[],
	preferredAppId?: string,
): CanvasDocSelection | null {
	const gadget = gadgets.find((app) => app.id === preferredAppId);
	return gadget ? { type: "gadget", id: gadget.id } : null;
}

/**
 * An app's detail, read through the cache. The library's app cards observe the
 * same query, and opening an app replaces the library with the app: when the
 * cards leave mid-fetch, TanStack Query cancels that fetch for everyone who
 * shared it. One retry starts a fetch of our own, so the app still opens on
 * its linked output rather than its raw manifest.
 */
export async function fetchGadgetDetail(
	queryClient: ReturnType<typeof useQueryClient>,
	workspaceId: string,
	gadgetId: string,
	/** False once the page left or chose something else; then no retry. */
	stillWanted: () => boolean,
) {
	const options = canvasGadgetDetailQueryOptions(workspaceId, gadgetId);
	try {
		return await queryClient.fetchQuery(options);
	} catch (error) {
		if (!isCancelledError(error) || !stillWanted()) throw error;
		return queryClient.fetchQuery(options);
	}
}

/** First-party output entries open their semantic editor instead of raw manifest JSON. */
export function linkedOutputIdFromManifest(
	manifest: OsGadgetManifest | null | undefined,
): string | null {
	return outputIdFromHref(manifest?.entry);
}

export function archiveMatchesDoc(
	item: { gadgetId?: string; outputId?: string },
	doc: CanvasWorkpieceSelection,
) {
	return doc.type === "gadget"
		? doc.id === item.gadgetId
		: doc.type === "output" &&
				(doc.id === item.outputId ||
					(item.outputId === undefined &&
						doc.linkedGadgetId === item.gadgetId));
}
