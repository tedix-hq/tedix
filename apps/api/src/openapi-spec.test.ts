/**
 * Regression: the generated OpenAPI document must equal the explicit external
 * operation manifest. RPC stays the complete backend surface.
 */

import { OpenAPIGenerator } from "@orpc/openapi";
import { ZodToJsonSchemaConverter } from "@orpc/zod";
import { describe, expect, it } from "vite-plus/test";
import {
	createPublicOpenApiGenerateOptions,
	stripPublicRestMarker,
} from "./openapi-document";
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
		const generator = new OpenAPIGenerator({
			converters: [new ZodToJsonSchemaConverter()],
		});

		const spec = (await generator.generate(
			apiRouter,
			createPublicOpenApiGenerateOptions(),
		)) as {
			paths?: Record<string, Record<string, unknown>>;
		};
		stripPublicRestMarker(spec);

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
