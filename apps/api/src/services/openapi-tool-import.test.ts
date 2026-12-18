import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
	inputSchemaForOperation,
	operationRequiresAuth,
	providerManagedCredentialHeaderNames,
} from "./openapi-operations";
import {
	buildOpenApiSyncMetadata,
	mergeStoredOpenApiImportInput,
} from "./openapi-sync-config";
import {
	executeOpenApiToolImport,
	openApiToolImportTestInternals,
} from "./openapi-tool-import";
import { defaultOpenApiWidgetForOutput } from "./openapi-widget-defaults";

const CANARY = "https://hooks.example.test/secret-token";

vi.mock("@tedix/db/queries/app-records", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/queries/app-records")>()),
	getAppById: vi.fn(async (_db: unknown, id: string) => ({
		id,
		slug: "orders",
		organizationId: "00000000-0000-4000-8000-000000000001",
		metadata: {},
	})),
	updateApp: vi.fn(async () => null),
}));
vi.mock("@tedix/db/queries/tools/app-tools", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("@tedix/db/queries/tools/app-tools")
	>()),
	getToolsByAppId: vi.fn(async () => [
		{
			id: "tool-row-1",
			toolId: "orders.removed",
			config: { transport: "external", method: "GET", endpoint: "/gone" },
		},
	]),
	deleteTool: vi.fn(async () => undefined),
}));
vi.mock("./reconcile-portable-webmcp-profiles", () => ({
	reconcilePublishedWebMcpProfiles: vi.fn(async () => {
		throw new TypeError(`profile write failed for ${CANARY}`);
	}),
}));

afterEach(() => vi.restoreAllMocks());

const baseResult = {
	appId: "7a2f8b3c-d4e5-4f6a-b1c2-3d4e5f6a7b8c",
	dryRun: false,
	totalOperations: 1,
	planned: 1,
	created: 0,
	updated: 1,
	inSync: 0,
	deleted: 0,
	skipped: 0,
	failed: 0,
};

describe("OpenAPI tool import", () => {
	it("infers generated table column formats without treating every at suffix as a timestamp", () => {
		const widget = defaultOpenApiWidgetForOutput("list_places", {
			type: "object",
			properties: {
				results: {
					type: "array",
					items: {
						type: "object",
						properties: {
							lat: { type: "number" },
							format: { type: "string" },
							createdAt: { type: "string" },
							updated_at: { type: "string" },
							recorded: { type: "string", format: "date-time" },
							startDate: { type: "string" },
							endTime: { type: "string" },
						},
					},
				},
			},
		});

		expect(widget?.config).toMatchObject({
			layoutId: "list_places:results",
			layoutSpec: {
				elements: {
					table: {
						props: {
							columns: expect.arrayContaining([
								expect.objectContaining({ field: "lat", format: "number" }),
								expect.objectContaining({ field: "format", format: "text" }),
								expect.objectContaining({ field: "createdAt", format: "date" }),
								expect.objectContaining({
									field: "updated_at",
									format: "date",
								}),
								expect.objectContaining({ field: "recorded", format: "date" }),
								expect.objectContaining({ field: "startDate", format: "date" }),
								expect.objectContaining({ field: "endTime", format: "date" }),
							]),
						},
					},
				},
			},
		});
	});

	it("rejects injected arguments that collide with upstream parameters", () => {
		expect(() =>
			inputSchemaForOperation(
				{},
				{},
				{
					parameters: [
						{ name: "companyId", in: "query", schema: { type: "string" } },
					],
					"x-tedix-injected-arguments": {
						companyId: { type: "string" },
					},
				},
			),
		).toThrow("collides with transport parameter companyId");
	});

	it("rejects oversized specs before parsing them", async () => {
		const response = new Response("{}", {
			headers: {
				"content-length": String(
					openApiToolImportTestInternals.MAX_OPENAPI_SPEC_BYTES + 1,
				),
			},
		});

		await expect(
			openApiToolImportTestInternals.parseOpenApiSpecResponse(response),
		).rejects.toThrow("Publish a service-specific or pre-filtered spec");
	});

	it("fails a spec fetch that never answers", async () => {
		vi.stubGlobal(
			"fetch",
			(_url: string, init: RequestInit) =>
				new Promise((_resolve, reject) =>
					init.signal?.addEventListener("abort", () =>
						reject(init.signal?.reason),
					),
				),
		);
		await expect(
			openApiToolImportTestInternals.fetchOpenApiSpec(
				"https://api.example.test/openapi.json",
				20,
			),
		).rejects.toThrow(
			"OpenAPI spec fetch failed for https://api.example.test/openapi.json: timed out",
		);
		vi.unstubAllGlobals();
	});

	it("fails a spec whose body stalls mid-stream", async () => {
		vi.stubGlobal("fetch", async () => {
			const body = new ReadableStream<Uint8Array>({
				start(controller) {
					controller.enqueue(new TextEncoder().encode('{"openapi":'));
				},
			});
			return new Response(body);
		});
		await expect(
			openApiToolImportTestInternals.fetchOpenApiSpec(
				"https://api.example.test/openapi.json",
				20,
			),
		).rejects.toThrow("OpenAPI spec fetch failed for");
		vi.unstubAllGlobals();
	});

	it("plans both methods when primary and supplemental specs share a path", async () => {
		const specUrl = "https://api.example.test/openapi.json";
		const supplementalSpecUrl = "https://api.example.test/supplement.json";
		vi.stubGlobal("fetch", async (url: string) =>
			Response.json({
				openapi: "3.0.0",
				paths: {
					"/x":
						url === specUrl
							? { get: { operationId: "get_x" } }
							: { post: { operationId: "post_x" } },
				},
			}),
		);
		try {
			const result = await executeOpenApiToolImport({} as never, {
				appId: baseResult.appId,
				specUrl,
				supplementalSpecUrls: [supplementalSpecUrl],
				baseUrl: "https://api.example.test",
				dryRun: true,
				replaceExisting: false,
			});

			expect(result.items).toMatchObject([
				{ path: "/x", method: "GET", status: "wouldCreate" },
				{ path: "/x", method: "POST", status: "wouldCreate" },
			]);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("scrubs stale connectionLabel when provider-backed sync owns credentials", () => {
		const metadata = buildOpenApiSyncMetadata(
			{
				mcpConfig: {
					authMode: "authenticated",
					connectionLabel: "globex",
				},
			},
			{
				appId: "7a2f8b3c-d4e5-4f6a-b1c2-3d4e5f6a7b8c",
				specUrl: "https://api.globex.example/openapi.yaml",
				baseUrl: "https://my.globex.example/api/v1",
				namespace: "globex",
				connectionProviderId: "globex-api-key",
				connectionScope: "tenant",
				authHeader: "Authorization",
				authTemplate: "{token}",
				includePathPrefixes: ["/v1/mgmt", "/v2/mgmt"],
				excludePathPrefixes: ["/v1/mgmt/internal"],
				replaceExisting: true,
			},
			baseResult,
			"2026-05-09T18:33:32.499Z",
		);

		expect(metadata.mcpConfig?.connectionLabel).toBeUndefined();
		expect(metadata.mcpConfig?.openApiSync).toMatchObject({
			enabled: true,
			connectionProviderId: "globex-api-key",
			includePathPrefixes: ["/v1/mgmt", "/v2/mgmt"],
			excludePathPrefixes: ["/v1/mgmt/internal"],
			lastSyncedAt: "2026-05-09T18:33:32.499Z",
		});
	});

	it("derives tool auth from OpenAPI operation security", () => {
		const rootAuthedSpec = { security: [{ Authorization: [] }] };

		expect(operationRequiresAuth({}, {})).toBe(false);
		expect(operationRequiresAuth({}, {}, true)).toBe(true);
		expect(operationRequiresAuth(rootAuthedSpec, {})).toBe(true);
		expect(operationRequiresAuth(rootAuthedSpec, { security: [] })).toBe(false);
		expect(operationRequiresAuth(rootAuthedSpec, { security: [] }, true)).toBe(
			false,
		);
		expect(operationRequiresAuth(rootAuthedSpec, { security: [{}] })).toBe(
			false,
		);
		expect(
			operationRequiresAuth({}, { security: [{ Authorization: [] }] }),
		).toBe(true);
	});

	it("derives MCP annotations from HTTP method semantics", () => {
		const { annotationsForMethod, writeCapabilityForMethod } =
			openApiToolImportTestInternals;

		expect(annotationsForMethod("GET")).toEqual({
			readOnlyHint: true,
			destructiveHint: false,
			idempotentHint: true,
			openWorldHint: true,
		});
		expect(annotationsForMethod("POST")).toEqual({
			readOnlyHint: false,
			destructiveHint: false,
			idempotentHint: false,
			openWorldHint: true,
		});
		expect(annotationsForMethod("DELETE")).toEqual({
			readOnlyHint: false,
			destructiveHint: true,
			idempotentHint: true,
			openWorldHint: true,
		});
		expect(writeCapabilityForMethod("GET")).toBe("read");
		expect(writeCapabilityForMethod("POST")).toBe("write");
		expect(writeCapabilityForMethod("PUT")).toBe("write");
		expect(writeCapabilityForMethod("PATCH")).toBe("write");
		expect(writeCapabilityForMethod("DELETE")).toBe("destructive");
	});

	it("omits provider-injected credential headers from generated input schemas", () => {
		const operation = {
			parameters: [
				{
					name: "authorization",
					in: "header",
					required: true,
					description:
						"Authentication token, either an API key or wallet-signed message.",
					schema: { type: "string" },
				},
				{
					name: "x-nosana-api",
					in: "header",
					required: false,
					description: "Nosana API key",
					schema: { type: "string" },
				},
				{
					name: "x-user-id",
					in: "header",
					required: true,
					description:
						"Required when using Wallet Authentication. The public key used to sign authentication header.",
					schema: { type: "string" },
				},
				{
					name: "x-request-id",
					in: "header",
					required: false,
					description: "Caller trace identifier",
					schema: { type: "string" },
				},
				{
					name: "deployment",
					in: "path",
					required: true,
					schema: { type: "string" },
				},
			],
		};
		const omitParameterNames = providerManagedCredentialHeaderNames(
			{},
			{},
			operation,
			"Authorization",
		);
		const schema = inputSchemaForOperation({}, {}, operation, {
			omitParameterNames,
		});

		expect(schema.properties?.authorization).toBeUndefined();
		expect(schema.properties?.["x-nosana-api"]).toBeUndefined();
		expect(schema.properties?.["x-user-id"]).toBeUndefined();
		expect(schema.properties?.["x-request-id"]).toEqual({ type: "string" });
		expect(schema.properties?.deployment).toEqual({ type: "string" });
		expect(schema.required).toEqual(["deployment"]);
	});
});

describe("allowlist clearing", () => {
	const appId = "7a2f8b3c-d4e5-4f6a-b1c2-3d4e5f6a7b8c";
	const stored = {
		includeOperationIds: ["orders.list", "orders.detail"],
		includePathPrefixes: ["/orders"],
	};

	it("clears a stored allowlist when the caller passes null", () => {
		const merged = mergeStoredOpenApiImportInput(
			{
				appId,
				dryRun: false,
				includeOperationIds: null,
				includePathPrefixes: null,
			},
			stored,
		);
		expect(merged.includeOperationIds).toBeUndefined();
		expect(merged.includePathPrefixes).toBeUndefined();
	});
});

describe("profile reconciliation failure", () => {
	it("logs exception structure without the thrown text", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const appId = "7a2f8b3c-d4e5-4f6a-b1c2-3d4e5f6a7b8c";

		const result = await executeOpenApiToolImport({} as never, {
			appId,
			dryRun: false,
			spec: { openapi: "3.0.0", paths: {} },
			baseUrl: "https://api.example.test",
		});

		expect(result.deleted).toBe(1);
		const logged = JSON.stringify(error.mock.calls, (_key, value) =>
			value instanceof Error
				? { message: value.message, stack: value.stack }
				: value,
		);
		expect(logged).not.toContain("secret-token");
		expect(error).toHaveBeenCalledWith(
			"Portable WebMCP profile reconciliation failed",
			{ appId, exception: { type: "TypeError" } },
		);
	});
});
