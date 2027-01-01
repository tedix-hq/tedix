import {
	ConfirmSheetYearCopySchema,
	SheetYearCopyPlanSchema,
} from "@tedix/api-contract/schemas/os-sheet-year-copy";
import { z } from "zod";
import { osApi } from "./api";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import { errorMessage } from "./orpc-error";

const saveSchema = ConfirmSheetYearCopySchema.extend({
	title: z.string().trim().min(1).max(120),
	saveId: z.uuid(),
});

export async function callSheetYearCopy(
	workspaceId: string,
	outputId: string,
	method: "sheet.yearCopy.preview" | "sheet.yearCopy.save",
	args: unknown,
): Promise<AppRuntimeHostResult> {
	try {
		if (method === "sheet.yearCopy.preview") {
			const plan = SheetYearCopyPlanSchema.safeParse(args);
			if (!plan.success)
				return {
					ok: false,
					error: "bad_arguments",
					detail: plan.error.issues[0]?.message,
				};
			return {
				ok: true,
				value: await osApi.osWorkspaces.outputs.previewSheetYearCopy({
					outputId,
					plan: plan.data,
				}),
			};
		}
		const save = saveSchema.safeParse(args);
		if (!save.success) return { ok: false, error: "bad_arguments" };
		const { title, saveId, ...yearCopy } = save.data;
		const { output } = await osApi.osWorkspaces.outputs.duplicate({
			outputId,
			title,
			idempotencyKey: saveId,
			yearCopy,
		});
		return {
			ok: true,
			value: new URL(
				`/workspace/${workspaceId}?workpiece=output%3A${output.id}&pane=workpiece`,
				window.location.origin,
			).href,
		};
	} catch (error) {
		return {
			ok: false,
			error: "host_unavailable",
			detail: errorMessage(error, "The Sheet could not be copied. Try again."),
		};
	}
}
