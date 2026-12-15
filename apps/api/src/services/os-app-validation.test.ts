import { describe, expect, it } from "vite-plus/test";
import { validateAppSource } from "./os-app-validation";

const files = { "server.js": "export class App {}", "client.js": "" };
function runtime(status: number, body = "") {
	return {
		TEDI_SERVICE: { fetch: async () => new Response(body, { status }) },
	} as unknown as CloudflareEnv;
}
describe("app source validation", () => {
	it("accepts success without a version header", async () => {
		await expect(
			validateAppSource(runtime(200), files),
		).resolves.toBeUndefined();
	});
	it("returns the runtime's diagnostic for invalid source", async () => {
		const diagnostic = "server.js:1:1: Unexpected token";
		await expect(
			validateAppSource(runtime(400, diagnostic), files),
		).rejects.toMatchObject({
			code: "BAD_REQUEST",
			message: diagnostic,
		});
	});
	it("fails closed when the runtime cannot validate", async () => {
		await expect(validateAppSource(runtime(503), files)).rejects.toMatchObject({
			code: "BAD_GATEWAY",
		});
	});
});
