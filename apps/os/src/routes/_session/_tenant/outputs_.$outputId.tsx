import { createFileRoute } from "@tanstack/react-router";
import { OutputDetailPage } from "@/components/output-detail";
import { OutputDetailPending } from "@/components/output-detail-pending";
import {
	pdfPageFromSearch,
	READ_ONLY_OUTPUT_VIEW,
} from "@/lib/output-navigation";
import { parseCommentPassage, parseOutputPassage } from "@/lib/output-passage";
import { sheetSourceSearch } from "@/lib/sheet-source-link";

export const Route = createFileRoute("/_session/_tenant/outputs_/$outputId")({
	// `?view=read` keeps the saved file here instead of opening its editor.
	validateSearch: (
		search: Record<string, unknown>,
	): {
		view?: typeof READ_ONLY_OUTPUT_VIEW;
		passage?: string;
		cell?: string;
		heading?: string;
		page?: number;
		sourceVersion?: number;
		sourceLocation?: string;
	} => ({
		...sourceSearch(search),
		page: pdfPageFromSearch(search.page),
		...(search.view === READ_ONLY_OUTPUT_VIEW
			? {
					view: READ_ONLY_OUTPUT_VIEW,
					heading:
						typeof search.heading === "string" &&
						/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
							search.heading,
						)
							? search.heading
							: undefined,
					cell:
						typeof search.cell === "string" &&
						/^\d{1,16}:\d{1,2}:\d{1,5}:\d{1,3}$/.test(search.cell)
							? search.cell
							: undefined,
				}
			: {}),
		...(typeof search.passage === "string" &&
		(parseOutputPassage(search.passage) || parseCommentPassage(search.passage))
			? { passage: search.passage }
			: {}),
	}),
	loaderDeps: ({ search }) => ({
		sourceRequested: search.sourceVersion !== undefined,
	}),
	loader: ({ context, params, deps }) =>
		deps.sourceRequested
			? undefined
			: import("@/lib/workspace-route-loaders").then(
					({ prefetchOutputRoute }) =>
						prefetchOutputRoute(context.queryClient, params.outputId),
				),
	component: OutputDetailPage,
	pendingComponent: OutputDetailPending,
});

function sourceSearch(search: Record<string, unknown>) {
	if (search.sourceVersion === undefined && search.sourceLocation === undefined)
		return {};
	const source = sheetSourceSearch(search);
	return source
		? {
				sourceVersion: source.revision,
				sourceLocation: source.locator
					? JSON.stringify(source.locator)
					: undefined,
			}
		: { sourceVersion: 0 };
}
