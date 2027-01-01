import { documentTranslationInput } from "@tedix/api-contract/schemas/os-document-translation";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { z } from "zod";
import { osApi } from "./api";
import type { AppRuntimeHostResult } from "./app-runtime-protocol";
import { browserTranslator } from "./app-runtime-translation";

const saveInput = z.strictObject({
	translation: documentTranslationInput,
	idempotencyKey: z.uuid(),
});

export async function callDocTranslation(
	workspaceId: string,
	outputId: string,
	method: "doc.translation.draft" | "doc.translation.save",
	args: unknown,
	onSaved: () => void,
): Promise<AppRuntimeHostResult> {
	if (method === "doc.translation.draft") {
		const text = documentTranslationInput.shape.text.safeParse(args);
		if (!text.success) return { ok: false, error: "bad_arguments" };
		const factory = browserTranslator();
		if (!factory) return { ok: false, error: "host_unavailable" };
		const model = await factory.create({
			sourceLanguage: "de",
			targetLanguage: "en",
		});
		try {
			const draft = [];
			for (const part of text.data) draft.push(await model.translate(part));
			return { ok: true, value: draft };
		} finally {
			model.destroy?.();
		}
	}
	const request = saveInput.safeParse(args);
	if (!request.success || request.data.translation.workspaceId !== workspaceId)
		return { ok: false, error: "bad_arguments" };
	try {
		const { output } = await osApi.osWorkspaces.outputs.duplicate({
			outputId,
			...request.data,
		});
		onSaved();
		return { ok: true, value: { id: output.id } };
	} catch (error) {
		if (isRecord(error) && error.code === "CONFLICT")
			return {
				ok: false,
				error: "revision_conflict",
				detail:
					"The German document changed or moved. Close this review and open it again to use the latest version.",
			};
		throw error;
	}
}
