import {
	OpenAPIGenerator,
	type OpenAPIGeneratorGenerateOptions,
} from "@orpc/openapi";
import { ZodToJsonSchemaConverter } from "@orpc/zod";
import { platformDomain } from "@tedix/worker-kit/platform-hosts";
import { getApiDiscoveryUrls } from "./api-discovery";
import { isPublicProcedure, PUBLIC_REST_TAG } from "./rpc/openapi-filter";

/**
 * The spec version this API publishes. oRPC generates 3.2 and downgrades on
 * request; its default moved to `3.2.0` in `@orpc/openapi` 2.0.0-beta.34, so
 * pinning keeps the published document byte-comparable with what beta.23
 * emitted instead of changing the public contract inside a dependency bump.
 */
const OPENAPI_VERSION = "3.1.2" as const;

const OPENAPI_SPEC_BASE: OpenAPIGeneratorGenerateOptions<
	typeof OPENAPI_VERSION
>["base"] = {
	info: {
		title: "Tedix API",
		version: "1.0.0",
		description:
			"Multi-tenant AI app platform API. Build AI-powered apps by mapping your API endpoints to MCP tools with pre-built widget layouts.",
		contact: {
			name: "Tedix Support",
			url: `https://${platformDomain({ ENVIRONMENT: "production" })}`,
		},
	},
	security: [{ bearerAuth: [] }, { apiKey: [] }],
	components: {
		securitySchemes: {
			bearerAuth: {
				type: "http",
				scheme: "bearer",
				bearerFormat: "JWT",
				description: "Descope JWT token (user or M2M)",
			},
			apiKey: {
				type: "apiKey",
				in: "header",
				name: "X-API-Key",
				description: "Organization-scoped API key (sk_ prefix)",
			},
			tediJwt: {
				type: "http",
				scheme: "bearer",
				bearerFormat: "JWT",
				description:
					"Descope tedi JWT (container → API, exchanged from access key)",
			},
		},
	},
};

export async function generatePublicOpenApiDocument(
	router: Parameters<OpenAPIGenerator["generate"]>[0],
	apiUrl: string,
) {
	const { origin, documentation } = getApiDiscoveryUrls(apiUrl);
	const serverUrl = `${origin}/v1`;
	const servers = [{ url: serverUrl, description: "Configured API" }];
	const localServerUrl = "http://localhost:8787/v1";
	if (serverUrl !== localServerUrl) {
		servers.push({ url: localServerUrl, description: "Local Development" });
	}
	const generator = new OpenAPIGenerator({
		converters: [new ZodToJsonSchemaConverter()],
	});
	const document = await generator.generate(router, {
		version: OPENAPI_VERSION,
		base: {
			...OPENAPI_SPEC_BASE,
			servers,
			externalDocs: { description: "Tedix API reference", url: documentation },
		},
		filter: isPublicProcedure,
	});
	// The REST tag controls publication and should not appear as a docs group.
	for (const pathItem of Object.values(document.paths ?? {})) {
		for (const operation of Object.values(pathItem)) {
			if (
				operation &&
				typeof operation === "object" &&
				"tags" in operation &&
				Array.isArray(operation.tags)
			) {
				operation.tags = operation.tags.filter(
					(tag: string) => tag !== PUBLIC_REST_TAG,
				);
			}
		}
	}
	return document;
}
