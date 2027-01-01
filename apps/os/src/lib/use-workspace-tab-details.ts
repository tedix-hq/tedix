import { useQueries } from "@tanstack/react-query";
import type { OsGadget } from "@tedix/api-contract/schemas/os-gadgets";
import type { OsOutput } from "@tedix/api-contract/schemas/os-output-content";
import type { OsWorkspaceResource } from "@tedix/api-contract/schemas/os-workspace-resources";
import type { CanvasWorkpieceSelection } from "@/lib/canvas-search";
import { isAuthorizationError } from "@/lib/orpc-error";
import { canvasGadgetDetailQueryOptions } from "@/lib/query-options/workspace-apps";
import { outputDetailQueryOptions } from "@/lib/query-options/workspaces";
import { workspaceOutputEditors } from "@/lib/workspace-output-editors";
import { isWorkspaceAccessDenied } from "@/lib/workspace-verification";

type Page<T> = { items: T[]; truncated: boolean };
type Detail<T> = { data: T | undefined; isPending: boolean; error: unknown };
type WorkspaceItem = { id: string; workspaceId: string | null };
export type OutputLinkFailure = "missing" | "moved" | "no-access";
type OutputLinkStatus = OutputLinkFailure | "archived";

function missingIds(
	page: Page<WorkspaceItem> | undefined,
	ids: Set<string>,
): string[] {
	if (!page || ids.size === 0) return [];
	const listed = new Set(page.items.map(({ id }) => id));
	return [...ids].filter((id) => !listed.has(id));
}

function withTabDetails<T extends WorkspaceItem>(
	page: Page<T> | undefined,
	details: Detail<T>[],
	workspaceId: string | null,
) {
	// A failed refetch retains the last successful data, even after removal.
	const items = details.flatMap(({ data, error }) =>
		data && data.workspaceId === workspaceId && !isWorkspaceAccessDenied(error)
			? [data]
			: [],
	);
	return {
		data:
			page && items.length
				? { ...page, items: [...page.items, ...items] }
				: page,
		pending: details.some(({ isPending }) => isPending),
	};
}

/** A bounded file rail cannot rule out links to items beyond its first page. */
export function useWorkspaceTabDetails({
	workspaceId,
	docs,
	gadgetPage,
	outputPage,
	resources,
	refetchInterval,
}: {
	workspaceId: string | null;
	docs: readonly CanvasWorkpieceSelection[];
	gadgetPage: Page<OsGadget> | undefined;
	outputPage: Page<OsOutput> | undefined;
	resources: readonly OsWorkspaceResource[];
	refetchInterval: number | false;
}) {
	const gadgetIds = new Set(
		docs.flatMap((doc) =>
			doc.type === "gadget"
				? [doc.id]
				: doc.type === "output" && doc.linkedGadgetId
					? [doc.linkedGadgetId]
					: [],
		),
	);
	const outputIds = new Set(
		docs.flatMap((doc) => (doc.type === "output" ? [doc.id] : [])),
	);
	for (const resource of resources) {
		const editorId = resource.metadata.gadgetId;
		if (
			resource.providerId === "tedix" &&
			resource.resourceType === "output" &&
			resource.status === "active" &&
			typeof editorId === "string" &&
			outputIds.has(resource.providerResourceId)
		)
			gadgetIds.add(editorId);
	}
	const gadgets = useQueries({
		queries: workspaceId
			? missingIds(gadgetPage, gadgetIds).map((id) => ({
					...canvasGadgetDetailQueryOptions(workspaceId, id),
					select: (data: { gadget: OsGadget }) => data.gadget,
					refetchInterval,
				}))
			: [],
		combine: (details) => withTabDetails(gadgetPage, details, workspaceId),
	});

	// Keep the file record after its URL has resolved to the editor tab.
	const editors = workspaceOutputEditors(resources, gadgets.data?.items ?? []);
	for (const [outputId, editorId] of editors)
		if (gadgetIds.has(editorId)) outputIds.add(outputId);
	// A list may contain archived rows. Use the authorized file detail before
	// opening one, just as for a link to a file outside the list.
	const activeOutputPage = outputPage && {
		...outputPage,
		items: outputPage.items.filter((output) => output.status === "active"),
	};
	const unlistedOutputIds = workspaceId
		? missingIds(activeOutputPage, outputIds)
		: [];
	const outputs = useQueries({
		queries: unlistedOutputIds.map((id) => ({
			...outputDetailQueryOptions(id),
			select: (data: { output: OsOutput }) => data.output,
			// A stale tab or editor link can outlive its Output.
			refetchInterval: (query: { state: { error: unknown } }) =>
				isWorkspaceAccessDenied(query.state.error) ? false : refetchInterval,
		})),
		combine: (details) => {
			const links: Partial<Record<string, OutputLinkStatus>> = {};
			for (const [index, id] of unlistedOutputIds.entries()) {
				const { data, error } = details[index]!;
				if (isWorkspaceAccessDenied(error)) {
					links[id] = isAuthorizationError(error) ? "no-access" : "missing";
					continue;
				}
				if (!data || error) continue;
				if (data.workspaceId !== workspaceId) links[id] = "moved";
				else if (data.status === "archived") links[id] = "archived";
			}
			return {
				...withTabDetails(activeOutputPage, details, workspaceId),
				links,
			};
		},
	});
	return {
		gadgets: gadgets.data,
		outputs: outputs.data,
		outputLinks: outputs.links,
		pending: gadgets.pending || outputs.pending,
	};
}
