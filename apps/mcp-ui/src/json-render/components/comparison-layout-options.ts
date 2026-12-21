import type { LayoutItem } from "@tedix/widget-ui/layouts";

export function buildComparePrompt(
	template: string | null | undefined,
	query: string | null | undefined,
	items: LayoutItem[],
): string {
	const titles = items.map((item) => item.title).filter(Boolean);
	const fallback = query
		? `Compare these results for ${query}: ${titles.join(", ")}`
		: `Compare these results: ${titles.join(", ")}`;

	if (!template) return fallback;

	return template
		.replaceAll("{query}", query ?? "")
		.replaceAll("{count}", String(items.length))
		.replaceAll("{items}", titles.join(", "));
}

export function resolveComparisonResults(
	results: LayoutItem[] | null | undefined,
	items: LayoutItem[] | null | undefined,
): LayoutItem[] {
	return results ?? items ?? [];
}

export function resolveComparisonDisplayMode(
	displayMode: string,
): "fullscreen" | "inline" {
	return displayMode === "fullscreen" || displayMode === "modal"
		? "fullscreen"
		: "inline";
}
