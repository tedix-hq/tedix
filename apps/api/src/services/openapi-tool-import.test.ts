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
const appId = "7a2f8b3c-d4e5-4f6a-b1c2-3d4e5f6a7b8c";
const baseUrl = "https://api.example.test";
const specUrl = `${baseUrl}/openapi.json`;
const { fetchOpenApiSpec, parseOpenApiSpecResponse, MAX_OPENAPI_SPEC_BYTES } =
	openApiToolImportTestInternals;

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

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

const baseResult = {
	appId,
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
						},
					},
				},
			},
		});

		expect(widget?.config).toHaveProperty(
			"layoutSpec.elements.table.props.columns",
			expect.arrayContaining([
				expect.objectContaining({ field: "lat", format: "number" }),
				expect.objectContaining({ field: "format", format: "text" }),
				expect.objectContaining({ field: "createdAt", format: "date" }),
				expect.objectContaining({ field: "updated_at", format: "date" }),
				expect.objectContaining({ field: "recorded", format: "date" }),
			]),
		);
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
		const response = new Response("invalid JSON", {
			headers: { "content-length": String(MAX_OPENAPI_SPEC_BYTES + 1) },
		});

		await expect(parseOpenApiSpecResponse(response)).rejects.toThrow(
			"Publish a service-specific or pre-filtered spec",
		);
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
		await expect(fetchOpenApiSpec(specUrl, 20)).rejects.toThrow("timed out");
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
		await expect(fetchOpenApiSpec(specUrl, 20)).rejects.toThrow("timed out");
	});

	it("plans both methods when JSON and supplemental YAML specs share a path", async () => {
		const supplementalSpecUrl = `${baseUrl}/supplement.yaml`;
		const supplementalSpec = `openapi: 3.0.0
paths:
  /x:
    post:
      operationId: post_x
`;
		vi.stubGlobal("fetch", async (url: string) =>
			url === specUrl
				? Response.json({
						openapi: "3.0.0",
						paths: { "/x": { get: { operationId: "get_x" } } },
					})
				: new Response(supplementalSpec),
		);
		const result = await executeOpenApiToolImport({} as never, {
			appId,
			specUrl,
			supplementalSpecUrls: [supplementalSpecUrl],
			baseUrl,
			dryRun: true,
			replaceExisting: false,
		});

		expect(result.items).toMatchObject([
			{ path: "/x", method: "GET", status: "wouldCreate" },
			{ path: "/x", method: "POST", status: "wouldCreate" },
		]);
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
				appId,
				specUrl,
				baseUrl,
				connectionProviderId: "globex-api-key",
			},
			baseResult,
		);

		expect(metadata.mcpConfig).not.toHaveProperty("connectionLabel");
		expect(metadata.mcpConfig?.openApiSync?.connectionProviderId).toBe(
			"globex-api-key",
		);
	});

	it("derives tool auth from OpenAPI operation security", () => {
		const rootAuthedSpec = { security: [{ Authorization: [] }] };

		expect(operationRequiresAuth({}, {}, true)).toBe(true);
		expect(operationRequiresAuth(rootAuthedSpec, {})).toBe(true);
		expect(operationRequiresAuth({}, rootAuthedSpec)).toBe(true);
		expect(operationRequiresAuth(rootAuthedSpec, { security: [] }, true)).toBe(
			false,
		);
		expect(
			operationRequiresAuth(rootAuthedSpec, {
				security: [{ Authorization: [] }, {}],
			}),
		).toBe(false);
	});

	it("omits provider-injected credential headers from generated input schemas", () => {
		const stringSchema = { type: "string" };
		const operation = {
			parameters: [
				{
					name: "authorization",
					in: "header",
					required: true,
					schema: stringSchema,
				},
				{
					name: "x-nosana-api",
					in: "header",
					description: "Nosana API key",
					schema: stringSchema,
				},
				{
					name: "x-user-id",
					in: "header",
					required: true,
					description: "Public key used for wallet authentication.",
					schema: stringSchema,
				},
				{
					name: "x-request-id",
					in: "header",
					description: "Caller trace identifier",
					schema: stringSchema,
				},
				{
					name: "deployment",
					in: "path",
					required: true,
					schema: stringSchema,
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

		expect(Object.keys(schema.properties ?? {}).sort()).toEqual([
			"deployment",
			"x-request-id",
		]);
		expect(schema.required).toEqual(["deployment"]);
	});

	it("clears a stored allowlist when the caller passes null", () => {
		const merged = mergeStoredOpenApiImportInput(
			{
				appId,
				dryRun: false,
				includeOperationIds: null,
				includePathPrefixes: null,
			},
			{
				includeOperationIds: ["orders.list"],
				includePathPrefixes: ["/orders"],
			},
		);
		expect(merged.includeOperationIds).toBeUndefined();
		expect(merged.includePathPrefixes).toBeUndefined();
	});

	it("finishes import and logs a redacted error when profile reconciliation fails", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});

		const result = await executeOpenApiToolImport({} as never, {
			appId,
			dryRun: false,
			spec: { openapi: "3.0.0", paths: {} },
			baseUrl,
		});

		expect(result.deleted).toBe(1);
		expect(error).toHaveBeenCalled();
		const logged = JSON.stringify(error.mock.calls, (_key, value) =>
			value instanceof Error
				? { message: value.message, stack: value.stack }
				: value,
		);
		expect(logged).not.toContain("secret-token");
	});
});
