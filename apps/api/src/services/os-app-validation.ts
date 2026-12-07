import { serviceBindingFetch } from "@tedix/api-client/internal";
import {
	APP_SOURCE_VALIDATION_VERSION,
	APP_SOURCE_VALIDATION_VERSION_HEADER,
	AppRuntimeConfigSchema,
	AppRuntimeFilesSchema,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { createError, ErrorCodes } from "../rpc/orpc";

export async function validateAppSource(
	env: Pick<CloudflareEnv, "TEDI_SERVICE">,
	files: Record<string, string>,
	compatibilityDate?: unknown,
) {
	AppRuntimeFilesSchema.parse(files);
	const config = AppRuntimeConfigSchema.parse({
		version: 1,
		compatibilityDate,
	});
	const response = await serviceBindingFetch(env.TEDI_SERVICE)(
		"https://tedi-runtime/__internal/workspace-app/validate",
		{
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				"X-Service-Binding": "true",
			},
			body: JSON.stringify({
				files,
				compatibilityDate: config.compatibilityDate,
				syntaxVersion: APP_SOURCE_VALIDATION_VERSION,
			}),
		},
	);
	// An older runtime rejects syntaxVersion as an unknown field. Distinguish
	// that deployment mismatch from an actual syntax or dry-load diagnostic.
	if (
		response.headers.get(APP_SOURCE_VALIDATION_VERSION_HEADER) ===
		String(APP_SOURCE_VALIDATION_VERSION)
	) {
		if (response.ok) return;
		if (response.status === 400)
			throw createError(
				ErrorCodes.BAD_REQUEST,
				(await response.text()).slice(0, 4000),
			);
	}
	throw createError(
		ErrorCodes.BAD_GATEWAY,
		"App validation unavailable; source was not saved",
	);
}
