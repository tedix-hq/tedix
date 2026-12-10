import { describe, expect, it, vi } from "vite-plus/test";
import {
	APP_SOURCE_VALIDATION_VERSION,
	APP_SOURCE_VALIDATION_VERSION_HEADER,
} from "@tedix/api-contract/schemas/os-app-runtime";
import { validateAppSource } from "./os-app-validation";

const files = { "server.js": "export class App {}", "client.js": "" };
function fixture(status = 200, body = "valid", supportsSyntax = true) {
	const fetch = vi.fn(
		async (_request: Request) =>
			new Response(body, {
				status,
				headers: supportsSyntax
					? {
							[APP_SOURCE_VALIDATION_VERSION_HEADER]: String(
								APP_SOURCE_VALIDATION_VERSION,
							),
						}
					: undefined,
			}),
	);
	return {
		fetch,
		env: { TEDI_SERVICE: { fetch } } as unknown as CloudflareEnv,
	};
}
describe("app source validation", () => {
	it("fails closed when the runtime cannot validate", async () => {
		const f = fixture(503);
		await expect(validateAppSource(f.env, files)).rejects.toMatchObject({
			code: "BAD_GATEWAY",
		});
	});
	it.each([200, 400])(
		"rejects an old runtime response (%s)",
		async (status) => {
			const f = fixture(status, "old runtime", false);
			await expect(validateAppSource(f.env, files)).rejects.toMatchObject({
				code: "BAD_GATEWAY",
			});
		},
	);
});
