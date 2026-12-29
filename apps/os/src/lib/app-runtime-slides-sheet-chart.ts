import {
	OsSheetChartSourceSchema,
	OsSlideSheetLinkProofSchema,
	OsSlideSheetSourceSchema,
} from "@tedix/api-contract/schemas/os-output-presentation";
import { z } from "zod";
import { osApi } from "@/lib/api";
import { everyPage } from "@/lib/query-options/workspaces";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import { isWorkspaceAccessDenied } from "./workspace-verification";

export async function callSlidesSheetChart(
	workspaceId: string,
	presentationId: string,
	method: string,
	args: unknown,
): Promise<AppRuntimeHostResult> {
	const { list, get } = osApi.osWorkspaces.outputs;
	if (method === "slides.sheetChart.values") {
		const request = z
			.object({
				source: OsSlideSheetSourceSchema,
				proof: OsSlideSheetLinkProofSchema.optional(),
			})
			.safeParse(args);
		if (!request.success) return { ok: false, error: "bad_arguments" };
		const { source, proof } = request.data;
		try {
			const { output, currentRevision, sheetValues, sheetLinkProof } =
				await get({
					outputId: source.outputId,
					sheetSelection: source,
					sheetLink: { presentationId, proof },
				});
			if (!sheetValues || currentRevision.content.kind !== "sheet")
				return { ok: true, value: { status: "missing" } };
			const sheet = currentRevision.content.workbook.sheets.find(
				({ id }) => id === source.sheetId,
			);
			return {
				ok: true,
				value: {
					status: "ready",
					label: `${output.title} · ${sheet?.name ?? "Sheet"}`,
					values: sheetValues,
					proof: sheetLinkProof,
				},
			};
		} catch (error) {
			// The API deliberately doesn't disclose the existence of inaccessible files.
			if (isWorkspaceAccessDenied(error))
				return { ok: true, value: { status: "unavailable" } };
			throw error;
		}
	}
	if (method === "slides.sheetChart.pastePreference") {
		// The iframe is sandboxed and has no persistent storage of its own.
		const key = "tedix.slides.sheet-paste";
		try {
			if (args === "linked" || args === "once") localStorage.setItem(key, args);
			return { ok: true, value: localStorage.getItem(key) };
		} catch {
			return { ok: true, value: null };
		}
	}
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
