import { OsSheetChartSourceSchema } from "@tedix/api-contract/schemas/os-output-presentation";
import { z } from "zod";
import { osApi } from "@/lib/api";
import { everyPage } from "@/lib/query-options/workspaces";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";

export async function callSlidesSheetChart(
	workspaceId: string,
	method: string,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	const { list, get } = osApi.osWorkspaces.outputs;
	if (method === "slides.sheetChart.sheets") {
		const input = {
			workspaceId,
			kind: "sheet",
			status: "active",
			limit: 100,
		} as const;
		const { items } = await everyPage(await list(input), (offset) =>
			list({ ...input, offset }),
		);
		return {
			ok: true,
			value: items.map(({ id, title }) => ({ id, title })),
		};
	}
	if (method === "slides.sheetChart.charts") {
		const outputId = z.uuid().safeParse(args);
		if (!outputId.success) return { ok: false, error: "bad_arguments" };
		const { output, currentRevision } = await get({
			workspaceId,
			outputId: outputId.data,
		});
		const { content } = currentRevision;
		if (output.status !== "active" || content.kind !== "sheet")
			return { ok: false, error: "not_permitted" };
		return {
			ok: true,
			value: content.workbook.sheets.flatMap((sheet) =>
				(sheet.charts ?? []).map((chart) => ({
					sheetId: sheet.id,
					chartId: chart.id,
					label: `${sheet.name} · ${chart.title || chart.range} (${chart.range})`,
				})),
			),
		};
	}
	if (method === "slides.sheetChart.snapshot") {
		const source = OsSheetChartSourceSchema.safeParse(args);
		if (!source.success) return { ok: false, error: "bad_arguments" };
		const { output, sheetChart } = await get({
			workspaceId,
			outputId: source.data.outputId,
			sheetTabId: source.data.sheetId,
			sheetChartId: source.data.chartId,
		});
		return {
			ok: true,
			value: output.status === "active" ? (sheetChart ?? null) : null,
		};
	}
	return { ok: false, error: "unknown_method" };
}
