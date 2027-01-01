import {
	SheetSourceLocatorSchema,
	type SheetCellSource,
	type SheetSourceLocator,
} from "@tedix/api-contract/schemas/os-sheet-source";

export function sheetSourceHref({
	outputId,
	revision,
	locator,
}: Pick<SheetCellSource, "outputId" | "revision"> & {
	locator?: SheetSourceLocator;
}) {
	const search = new URLSearchParams({
		sourceVersion: String(revision),
	});
	if (locator) search.set("sourceLocation", JSON.stringify(locator));
	return `/outputs/${outputId}?${search}`;
}

export function sheetSourceSearch(search: Record<string, unknown>):
	| {
			revision: number;
			locator?: SheetSourceLocator;
	  }
	| undefined {
	const revision = Number(search.sourceVersion);
	if (!Number.isSafeInteger(revision) || revision < 1) return;
	const raw = search.sourceLocation;
	if (raw === undefined) return { revision };
	try {
		const locator = SheetSourceLocatorSchema.safeParse(
			typeof raw === "string" && raw.length <= 512 ? JSON.parse(raw) : raw,
		);
		if (locator.success) return { revision, locator: locator.data };
	} catch {
		// An incomplete source address can't select a file version.
	}
}

export function sheetSourceLocation(locator: SheetSourceLocator): string {
	switch (locator.kind) {
		case "pdf":
			return `Page ${locator.page}`;
		case "image":
			return "Selected photo area";
		case "workbook":
			return `${locator.sheet}!${locator.range.toUpperCase()}`;
		case "text":
			return locator.firstLine === locator.lastLine
				? `Line ${locator.firstLine}`
				: `Lines ${locator.firstLine}–${locator.lastLine}`;
	}
}
