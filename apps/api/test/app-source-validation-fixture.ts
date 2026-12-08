import { expect } from "vite-plus/test";
import {
	APP_SOURCE_VALIDATION_VERSION,
	APP_SOURCE_VALIDATION_VERSION_HEADER,
} from "@tedix/api-contract/schemas/os-app-runtime";
import {
	AppSourceValidationError,
	validateAppModuleSyntax,
} from "@tedix/api-contract/utils/app-source-validation";

export async function validateAppSourceFixture(request: Request) {
	const { files, syntaxVersion } = (await request.json()) as {
		files: Record<string, string>;
		syntaxVersion: number;
	};
	expect(syntaxVersion).toBe(APP_SOURCE_VALIDATION_VERSION);
	const headers = {
		[APP_SOURCE_VALIDATION_VERSION_HEADER]: String(syntaxVersion),
	};
	try {
		validateAppModuleSyntax(files);
	} catch (error) {
		if (!(error instanceof AppSourceValidationError)) throw error;
		return new Response(error.message, { status: 400, headers });
	}
	return Response.json({ valid: true }, { headers });
}
