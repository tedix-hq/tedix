import { OsSlideSheetSourceSchema } from "@tedix/api-contract/schemas/os-output-presentation";
import { OS_SLIDE_TABLE_MAX_ROWS } from "@tedix/api-contract/utils/os-output-limits";
import { parseWorkbookRange } from "@tedix/api-contract/utils/os-workbook-pivot";
import { z } from "zod";
import { osApi } from "@/lib/api";
import { everyPage } from "@/lib/query-options/workspaces";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";

export async function listWorkspaceSheets(workspaceId: string) {
	const { list } = osApi.osWorkspaces.outputs;
	const input = {
		workspaceId,
		kind: "sheet",
		status: "active",
		limit: 100,
	} as const;
	const { items } = await everyPage(await list(input), (offset) =>
		list({ ...input, offset }),
	);
	return items.map(({ id, title }) => ({ id, title }));
}

export async function callReportFigures(
	workspaceId: string,
	method: string,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	if (method === "doc.figures.sheets")
		return { ok: true, value: await listWorkspaceSheets(workspaceId) };

	const { get } = osApi.osWorkspaces.outputs;
	if (method === "doc.figures.tabs") {
		const outputId = z.uuid().safeParse(args);
		if (!outputId.success) return { ok: false, error: "bad_arguments" };
		const { output, currentRevision } = await get({
			workspaceId,
			outputId: outputId.data,
		});
		if (
			output.workspaceId !== workspaceId ||
			output.status !== "active" ||
			currentRevision.content.kind !== "sheet"
		)
			return { ok: false, error: "not_permitted" };
		return {
			ok: true,
			value: currentRevision.content.workbook.sheets.map(({ id, name }) => ({
				id,
				name,
			})),
		};
	}
	if (method === "doc.figures.values" || method === "doc.figures.check") {
		const result = await readReportFigures(workspaceId, args);
		return result.ok && method === "doc.figures.values"
			? { ok: true, value: result.value.rows }
			: result;
	}
	return { ok: false, error: "unknown_method" };
}

export async function readReportFigures(
	workspaceId: string,
	args: unknown,
): Promise<
	| { ok: false; error: "bad_arguments" | "not_permitted" }
	| { ok: true; value: { rows: string[][]; revisionId: string } }
> {
	const request = OsSlideSheetSourceSchema.safeParse(args);
	if (!request.success || request.data.kind !== "table")
		return { ok: false, error: "bad_arguments" };
	const range = parseWorkbookRange(request.data.range);
	if (
		!range ||
		range.columnEnd - range.columnStart !== 1 ||
		range.rowEnd - range.rowStart >= OS_SLIDE_TABLE_MAX_ROWS
	)
		return { ok: false, error: "bad_arguments" };
	const { output, currentRevision, sheetValues } =
		await osApi.osWorkspaces.outputs.get({
			workspaceId,
			outputId: request.data.outputId,
			sheetSelection: request.data,
		});
	if (
		output.workspaceId !== workspaceId ||
		output.status !== "active" ||
		sheetValues?.kind !== "table"
	)
		return { ok: false, error: "not_permitted" };
	return {
		ok: true,
		value: {
			rows: sheetValues.rows,
			revisionId: currentRevision.id,
		},
	};
}
