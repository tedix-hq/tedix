import type { osApi } from "@/lib/api";

/** Longest query considered when matching; anything past it cannot narrow. */
export const MAX_TOOL_QUERY_CHARS = 200;

export type AppToolsListResponse = Awaited<
	ReturnType<typeof osApi.appTools.list>
>;
// An absent requiredScopes value means unreported, rather than no access required.
export type ToolRowData = AppToolsListResponse["data"][number];
export type AdapterRowData = Awaited<
	ReturnType<typeof osApi.appAdapters.list>
>["data"][number];
export type PendingReview = Awaited<
	ReturnType<typeof osApi.appTools.listPendingReviews>
>["reviews"][number];
export type ReviewInputSchema = PendingReview["after"]["inputSchema"];
