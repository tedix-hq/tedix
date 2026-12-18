/**
 * Regression: the generated OpenAPI document must equal the explicit external
 * operation manifest. RPC stays the complete backend surface.
 */

import { describe, expect, it } from "vite-plus/test";
import { generatePublicOpenApiDocument } from "./openapi-document";
import { PUBLIC_REST_OPERATIONS } from "./rpc/public-rest-operations";
import { apiRouter } from "./rpc/routers/index";

const HTTP_METHODS = new Set([
	"get",
	"put",
	"post",
	"delete",
	"patch",
	"head",
	"options",
	"trace",
]);

describe("OpenAPI spec generation", () => {
	it("generates exactly the operation-opt-in public contract", async () => {
		// Check the served router against the same generator used for the contract.
		const spec = await generatePublicOpenApiDocument(
			apiRouter,
			"https://api.example.test/",
		);
		expect(spec.servers?.[0]?.url).toBe("https://api.example.test/v1");
		expect(spec.externalDocs?.url).toBe("https://api.example.test/docs");

		const generatedOperations = Object.entries(spec.paths ?? {}).flatMap(
			([path, pathItem]) =>
				Object.keys(pathItem)
					.filter((method) => HTTP_METHODS.has(method))
					.map((method) => `${method.toUpperCase()} ${path}`),
		);
		expect(generatedOperations.sort()).toEqual(
			[...PUBLIC_REST_OPERATIONS].sort(),
		);

		// Runtime, credential, governance, secret, and observability internals
		// remain available through RPC/MCP but are absent from REST/OpenAPI.
		for (const privatePath of [
			"/analytics/tool-calls/payloads",
			"/connections/store-api-key",
			"/content/apps/{appId}/sources",
			"/docs/sites",
			"/mcp-payments/events",
			"/seo/research-keywords",
			"/submissions",
			"/tedis/{tediId}/auth/rotate-access-key",
			"/tedis/{tediId}/domains",
			"/tedis/{tediId}/secrets",
			"/tedis/{tediId}/sessions/state",
			"/tedis/{tediId}/storage/file",
			"/work-items",
		]) {
			expect(spec.paths?.[privatePath]).toBeUndefined();
		}
	});
});
