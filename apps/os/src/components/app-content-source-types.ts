export const SOURCE_TYPE_LABELS = {
	webpage: "Webpage",
	website: "Website",
	sitemap: "Sitemap",
	rss: "RSS feed",
	manual: "Manual",
	pdf: "PDF",
} as const;

export type SourceType = keyof typeof SOURCE_TYPE_LABELS;

export const SOURCE_TYPES = Object.keys(SOURCE_TYPE_LABELS) as [
	SourceType,
	...SourceType[],
];
