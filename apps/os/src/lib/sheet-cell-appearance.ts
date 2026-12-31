import type { OsWorkbookCellFormat } from "@tedix/api-contract/schemas/os-output-workbook";

type Edge = NonNullable<NonNullable<OsWorkbookCellFormat["borders"]>["left"]>;
const borderLines: Record<Edge["style"], string> = {
	hair: "1px solid",
	thin: "1px solid",
	medium: "2px solid",
	thick: "3px solid",
	double: "3px double",
	dotted: "1px dotted",
	dashed: "1px dashed",
	mediumDashed: "2px dashed",
	dashDot: "1px dashed",
	mediumDashDot: "2px dashed",
	dashDotDot: "1px dashed",
	mediumDashDotDot: "2px dashed",
	slantDashDot: "2px dashed",
};

function line(edge: Edge | undefined) {
	return edge
		? `${borderLines[edge.style]} ${edge.color ?? "currentColor"}`
		: undefined;
}

export function sheetFontFamily(name: string | undefined) {
	return name ? `${JSON.stringify(name)}, sans-serif` : undefined;
}

export function sheetCellAppearance(format: OsWorkbookCellFormat | undefined) {
	return {
		fontFamily: sheetFontFamily(format?.fontFamily),
		borderTop: line(format?.borders?.top),
		borderRight: line(format?.borders?.right),
		borderBottom: line(format?.borders?.bottom),
		borderLeft: line(format?.borders?.left),
	};
}
