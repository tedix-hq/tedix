import { beforeEach, describe, expect, it } from "vite-plus/test";
import { callSandboxFreeCmsProxyTool } from "./cms-proxy";
import { mediaToFieldValue, mediaUpload } from "./cms-proxy-media";
import { buildCmsAuthHeaderCandidates, isJwt } from "./cms-proxy-auth";
import { type CmsProxyContext, type ToolResult } from "./cms-proxy-runtime";
import { callCmsRest } from "./cms-proxy-rest";
import { callTenantMcpTool } from "./cms-proxy-tenant-mcp";
import { clearTenantMcpEras } from "./cms-proxy-tenant-mcp-era";
import { registerCmsProxyTools } from "./cms-proxy-tools";

import {
	baseContext,
	buildCmsAuthHeaders,
	emdashMcpHandshake,
	EMDASH_HANDSHAKE,
} from "./__tests__/cms-proxy-fixtures";

// Each test starts without a remembered tenant MCP era, so the first native
// call pays the discover probe exactly as a cold isolate does.
beforeEach(() => clearTenantMcpEras());

type McpCall = Record<string, any>;

const ctxWith = (
	fetch: (request: Request) => Promise<Response> | Response,
	overrides: Partial<CmsProxyContext> = {},
): CmsProxyContext => ({
	...baseContext,
	...overrides,
	cmsDispatch: { fetch } as unknown as Fetcher,
});

const mcpResult = (id: unknown, data: unknown, isError = false) =>
	Response.json({
		jsonrpc: "2.0",
		id,
		result: {
			content: [
				{
					type: "text",
					text: typeof data === "string" ? data : JSON.stringify(data),
				},
			],
			...(isError ? { isError: true } : {}),
		},
	});

// A tenant reached over native MCP with the service PAT: handshakes are
// answered by the released Emdash fixture, every tools/call by `answer`.
const nativeMcpCtx = (answer: (call: McpCall) => Response) =>
	ctxWith(
		async (request) => {
			const body = (await request.json()) as McpCall;
			return emdashMcpHandshake(body) ?? answer(body);
		},
		{ serviceApiKey: "ec_pat_secret" },
	);

const parsed = (result: ToolResult | null) =>
	JSON.parse(result?.content[0]?.text ?? "{}");

// The MediaValue must reach agents both as text and as structured content.
const expectMediaValue = (result: ToolResult, value: unknown) => {
	expect(result).toHaveProperty("structuredContent", value);
	expect(parsed(result)).toEqual(value);
};

const pngUpload = {
	filename: "cover.png",
	mimeType: "image/png",
	dataBase64: btoa("png"),
};

describe("isJwt", () => {
	it("accepts a compact JWT shape and rejects Emdash token formats", () => {
		expect(isJwt("aaa.bbb.ccc")).toBe(true);
		expect(isJwt("ec_pat_secret")).toBe(false);
		expect(isJwt("ec_oat_secret")).toBe(false);
	});
});

describe("versioned block schema proxy", () => {
	const blockField = { slug: "heading", label: "Heading", type: "string" };
	const timestamps = {
		createdAt: "2026-09-26T00:00:00Z",
		updatedAt: "2026-09-26T00:00:00Z",
	};
	const blockType = {
		id: "block_1",
		slug: "hero",
		label: "Hero",
		currentVersion: 1,
		source: "user",
		versions: [
			{
				id: "version_1",
				blockTypeId: "block_1",
				version: 1,
				fields: [blockField],
				fingerprint: "fingerprint_1",
				active: true,
				...timestamps,
			},
		],
		...timestamps,
	};

	it("checks block and upload payloads against the registered schemas", () => {
		type Schema = { safeParse(value: unknown): { success: boolean } };
		const tools = new Map<
			string,
			{ inputSchema: Schema; outputSchema?: Schema }
		>();
		registerCmsProxyTools(
			{
				registerTool: (name: string, definition: any) =>
					tools.set(name, definition),
			} as any,
			baseContext,
		);
		const accepts = (name: string, input: unknown) =>
			tools.get(name)?.inputSchema.safeParse(input).success;
		const returns = (name: string, data: unknown) =>
			tools.get(name)?.outputSchema?.safeParse({ success: true, data }).success;
		const hero = { slug: "hero", label: "Hero", fields: [blockField] };

		expect(returns("schema_list_block_types", { items: [blockType] })).toBe(
			true,
		);
		expect(returns("schema_get_block_type", { item: blockType })).toBe(true);
		expect(accepts("media_upload", pngUpload)).toBe(true);
		expect(accepts("schema_create_block_type", hero)).toBe(true);
		expect(
			accepts("schema_create_block_type", { ...hero, slug: "Bad Slug" }),
		).toBe(false);
		expect(
			accepts("schema_create_block_type", {
				...hero,
				fields: [{ ...blockField, type: "reference" }],
			}),
		).toBe(false);
		expect(
			accepts("schema_update_block_type", {
				slug: "hero",
				expectedFingerprint: "",
				breaking: true,
			}),
		).toBe(false);
		const activate = { slug: "hero", expectedFingerprint: "fingerprint_1" };
		expect(
			accepts("schema_activate_block_type_version", {
				...activate,
				version: 0,
			}),
		).toBe(false);
		expect(
			accepts("schema_activate_block_type_version", {
				...activate,
				version: 2,
			}),
		).toBe(true);
		expect(
			accepts("schema_create_field", {
				collection: "pages",
				slug: "sections",
				label: "Sections",
				type: "blocks",
				validation: { allowedTypes: ["hero"], retiredTypes: ["old_hero"] },
			}),
		).toBe(true);
	});

	it("maps all five tools to Emdash REST with human JWT attribution", async () => {
		const requests: unknown[] = [];
		const ctx = ctxWith(
			async (request) => {
				const path = new URL(request.url).pathname;
				requests.push({
					method: request.method,
					path,
					body: request.body ? await request.json() : undefined,
					cookie: request.headers.get("cookie"),
					authorization: request.headers.get("authorization"),
				});
				return Response.json({
					success: true,
					data:
						request.method === "GET" && path.endsWith("/block-types")
							? { items: [blockType] }
							: { item: blockType },
				});
			},
			{ forwardedAuth: "aaa.bbb.ccc", serviceApiKey: "ec_pat_secret" },
		);
		const update = {
			expectedFingerprint: "fingerprint_1",
			fields: [blockField],
			breaking: true,
		};
		const cases = [
			["schema_list_block_types", {}, "GET", "", undefined],
			["schema_get_block_type", { slug: "hero" }, "GET", "/hero", undefined],
			[
				"schema_create_block_type",
				{ slug: "hero", label: "Hero", fields: [blockField] },
				"POST",
				"",
				{ slug: "hero", label: "Hero", fields: [blockField] },
			],
			[
				"schema_update_block_type",
				{ slug: "hero", ...update },
				"PUT",
				"/hero",
				update,
			],
			[
				"schema_activate_block_type_version",
				{ slug: "hero", version: 2, expectedFingerprint: "fingerprint_1" },
				"POST",
				"/hero/versions/2/activate",
				{ expectedFingerprint: "fingerprint_1" },
			],
		] as const;
		for (const [name, args, method, suffix, body] of cases) {
			const result = await callCmsRest(ctx, name, args);
			expect(result.isError, name).toBeUndefined();
			expect(parsed(result).data, name).toEqual(
				name === "schema_list_block_types"
					? { items: [blockType] }
					: { item: blockType },
			);
			expect(requests.at(-1)).toEqual({
				method,
				path: `/_emdash/api/schema/block-types${suffix}`,
				body,
				cookie: "DS=aaa.bbb.ccc",
				authorization: null,
			});
		}
		expect(requests).toHaveLength(cases.length);
	});

	it("passes blocks field allowlists to the collection schema route", async () => {
		let sent: unknown;
		const ctx = ctxWith(
			async (request) => {
				expect(request.method).toBe("POST");
				expect(new URL(request.url).pathname).toBe(
					"/_emdash/api/schema/collections/pages/fields",
				);
				sent = await request.json();
				return Response.json({ success: true, data: { item: {} } });
			},
			{ internalAuthToken: "internal_secret" },
		);
		const validation = { allowedTypes: ["hero"], retiredTypes: ["old_hero"] };
		const result = await callCmsRest(ctx, "schema_create_field", {
			collection: "pages",
			slug: "sections",
			label: "Sections",
			type: "blocks",
			validation,
		});
		expect(result.isError).toBeUndefined();
		expect(sent).toMatchObject({ type: "blocks", validation });
	});

	it.each([
		["schema_update_block_type", { slug: "hero", expectedFingerprint: "old" }],
		[
			"schema_activate_block_type_version",
			{ slug: "hero", version: 2, expectedFingerprint: "old" },
		],
	])(
		"preserves %s REST conflicts without retrying a write",
		async (name, args) => {
			let calls = 0;
			// The REST transport (no PAT). The native transport's conflict is
			// proven against real Emdash in tenant-mcp-emdash.test.ts.
			const ctx = ctxWith(
				() => {
					calls++;
					return Response.json(
						{
							success: false,
							error: { code: "CONFLICT", message: "Block type changed" },
						},
						{ status: 409 },
					);
				},
				{ internalAuthToken: "internal_secret" },
			);
			const result = await callCmsRest(ctx, name, args);
			expect(result.isError).toBe(true);
			expect(result.content[0]?.text).toContain("CONFLICT");
			expect(calls).toBe(1);
		},
	);
});

describe("buildCmsAuthHeaderCandidates", () => {
	it("attests a human JWT without granting tenant internal-admin authority", () => {
		const headers =
			buildCmsAuthHeaders({
				...baseContext,
				forwardedAuth: "aaa.bbb.ccc",
				internalAuthToken: "internal_secret",
			}) ?? {};
		expect(headers).toMatchObject({
			Cookie: "DS=aaa.bbb.ccc",
			"X-Tedix-CMS-Forwarded-User-Auth": "internal_secret",
		});
		expect(headers["X-Tedix-CMS-Internal-Auth"]).toBeUndefined();
	});

	it("forwards user JWTs as the DS cookie over stored service PATs", () => {
		expect(
			buildCmsAuthHeaders({
				...baseContext,
				serviceApiKey: "ec_pat_secret",
				forwardedAuth: "aaa.bbb.ccc",
			}),
		).toEqual({
			Accept: "application/json",
			Cookie: "DS=aaa.bbb.ccc",
			"X-EmDash-Request": "1",
		});
	});

	it("never retries a human JWT with a privileged site credential", () => {
		expect(
			buildCmsAuthHeaderCandidates({
				...baseContext,
				serviceApiKey: "ec_pat_secret",
				internalAuthToken: "internal_secret",
				forwardedAuth: "aaa.bbb.ccc",
			}).map((candidate) => candidate.source),
		).toEqual(["jwt"]);
	});

	it("lets a verified platform admin recover from a CMS cookie 401", async () => {
		const seenAuth: string[] = [];
		const ctx = ctxWith(
			(request) => {
				seenAuth.push(
					request.headers.get("cookie") ??
						request.headers.get("authorization") ??
						"",
				);
				if (request.headers.has("cookie"))
					return new Response("Authentication failed", { status: 401 });
				return Response.json({ success: true, data: { taxonomies: [] } });
			},
			{
				isPlatformAdmin: true,
				forwardedAuth: "aaa.bbb.ccc",
				serviceApiKey: "ec_pat_secret",
			},
		);
		const result = await callCmsRest(ctx, "taxonomy_list", {});
		expect(result.isError).toBeUndefined();
		expect(seenAuth).toEqual(["DS=aaa.bbb.ccc", "Bearer ec_pat_secret"]);
	});

	it("fails a human taxonomy delete on 403 without replaying as the site service", async () => {
		const authHeaders: unknown[] = [];
		const ctx = ctxWith(
			(request) => {
				authHeaders.push({
					cookie: request.headers.get("cookie"),
					authorization: request.headers.get("authorization"),
					internal: request.headers.get("X-Tedix-CMS-Internal-Auth"),
				});
				return Response.json({ error: "Forbidden" }, { status: 403 });
			},
			{
				isPlatformAdmin: true,
				forwardedAuth: "aaa.bbb.ccc",
				serviceApiKey: "ec_pat_secret",
				internalAuthToken: "internal_secret",
			},
		);
		const result = await callCmsRest(ctx, "taxonomy_delete", {
			name: "topics",
		});
		expect(result.isError).toBe(true);
		expect(authHeaders).toEqual([
			{ cookie: "DS=aaa.bbb.ccc", authorization: null, internal: null },
		]);
	});

	it("falls back to service PATs as bearer tokens", () => {
		expect(
			buildCmsAuthHeaders({ ...baseContext, serviceApiKey: "ec_pat_secret" }),
		).toEqual({
			Accept: "application/json",
			Authorization: "Bearer ec_pat_secret",
			"X-EmDash-Request": "1",
		});
	});

	it("never forwards platform API keys, falling back to the internal Site Builder header", () => {
		expect(
			buildCmsAuthHeaders({
				...baseContext,
				serviceApiKey: "sk_platform_api_key",
			}),
		).toBeNull();
		expect(
			buildCmsAuthHeaders({
				...baseContext,
				forwardedAuth: "sk_platform_api_key",
			}),
		).toBeNull();
		expect(
			buildCmsAuthHeaders({
				...baseContext,
				serviceApiKey: "sk_platform_api_key",
				internalAuthToken: "internal_secret",
			}),
		).toEqual({
			Accept: "application/json",
			"X-Tedix-CMS-Internal-Auth": "internal_secret",
			"X-EmDash-Request": "1",
		});
	});
});

describe("mediaToFieldValue", () => {
	it("converts the tenant MCP media_get envelope into a local MediaValue", async () => {
		const ctx = nativeMcpCtx((call) => {
			expect(call.params?.name).toBe("media_get");
			return mcpResult(call.id, {
				item: {
					id: "01MEDIA",
					filename: "feature.png",
					mimeType: "image/png",
					storageKey: "feature.png",
				},
			});
		});
		const result = await mediaToFieldValue(ctx, { mediaId: "01MEDIA" });
		expect(result.isError).toBeUndefined();
		expectMediaValue(result, {
			provider: "local",
			id: "01MEDIA",
			filename: "feature.png",
			mimeType: "image/png",
			meta: { storageKey: "feature.png" },
		});
	});

	it("converts the native media_get envelope into a local MediaValue", async () => {
		const display = {
			filename: "feature.png",
			mimeType: "image/png",
			width: 1024,
			height: 768,
			focalX: 0,
			focalY: 1,
			blurhash: "LTEST",
			dominantColor: "rgb(10,20,30)",
			alt: "A featured image",
		};
		const ctx = ctxWith(
			(request) => {
				expect(new URL(request.url).pathname).toBe(
					"/_emdash/api/media/01MEDIA",
				);
				return Response.json({
					success: true,
					data: {
						item: {
							id: "01MEDIA",
							...display,
							storageKey: "feature.png",
							status: "ready",
						},
					},
				});
			},
			{ internalAuthToken: "internal_secret" },
		);
		const result = await mediaToFieldValue(ctx, { mediaId: "01MEDIA" });
		expect(result.isError).toBeUndefined();
		expectMediaValue(result, {
			provider: "local",
			id: "01MEDIA",
			...display,
			meta: { storageKey: "feature.png" },
		});
	});
});

describe("mediaUpload", () => {
	it.each([
		[{ filename: "remote.png", url: "https://cdn.example.test/remote.png" }],
		[{ ...pngUpload, url: "https://cdn.example.test/remote.png" }],
	])("rejects URL uploads before contacting the tenant", async (args) => {
		const result = await mediaUpload(baseContext, args);
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("URL uploads are unsupported");
	});

	it.each([
		[{ filename: "cover.png", mimeType: "image/png" }, "are required"],
		[{ ...pngUpload, dataBase64: "%%%not-base64%%%" }, "not valid base64"],
	])(
		"rejects missing or invalid bytes before touching the tenant",
		async (args, message) => {
			const result = await mediaUpload(
				{ ...baseContext, internalAuthToken: "internal_secret" },
				args,
			);
			expect(result.isError).toBe(true);
			expect(result.content[0]?.text).toContain(message);
		},
	);

	it("uploads through native media_upload with the service PAT and returns the stable success envelope", async () => {
		const calls: Array<{
			authorization: string | null;
			body: McpCall;
			path: string;
		}> = [];
		const item = { id: "media_1", filename: "cover.png", storageKey: "01J" };
		const ctx = ctxWith(
			async (request) => {
				const body = (await request.json()) as McpCall;
				calls.push({
					authorization: request.headers.get("authorization"),
					body,
					path: new URL(request.url).pathname,
				});
				return emdashMcpHandshake(body) ?? mcpResult(body.id, { item });
			},
			{ serviceApiKey: "ec_pat_secret" },
		);

		const result = await mediaUpload(ctx, { ...pngUpload, alt: "Cover" });

		expect(result.isError).toBeUndefined();
		expect(parsed(result)).toEqual({ success: true, data: { item } });
		expect(calls.map((call) => call.body.method)).toEqual([
			...EMDASH_HANDSHAKE,
			"tools/call",
		]);
		expect(calls.every((call) => call.path === "/_emdash/api/mcp")).toBe(true);
		expect(
			calls.every((call) => call.authorization === "Bearer ec_pat_secret"),
		).toBe(true);
		expect(calls[3]?.body.params).toMatchObject({
			name: "media_upload",
			arguments: {
				filename: "cover.png",
				base64: btoa("png"),
				contentType: "image/png",
				alt: "Cover",
			},
		});
	});

	it("updates stale alt and caption after native content-hash deduplication", async () => {
		const toolCalls: McpCall[] = [];
		let storedItem: Record<string, unknown> = {
			id: "existing",
			alt: null,
			caption: null,
		};
		const ctx = nativeMcpCtx((call) => {
			toolCalls.push(call);
			if (call.params?.name === "media_upload")
				return mcpResult(call.id, { item: storedItem, deduplicated: true });
			storedItem = { ...storedItem, ...call.params.arguments };
			return mcpResult(call.id, { item: storedItem });
		});
		const args = { ...pngUpload, alt: "Cover", caption: "Credit" };

		const result = await mediaUpload(ctx, args);

		expect(result.isError).toBeUndefined();
		expect(parsed(result)).toEqual({
			success: true,
			data: {
				item: { id: "existing", alt: "Cover", caption: "Credit" },
				deduplicated: true,
			},
		});
		expect(toolCalls[1]?.params).toMatchObject({
			name: "media_update",
			arguments: { id: "existing", alt: "Cover", caption: "Credit" },
		});

		expect((await mediaUpload(ctx, args)).isError).toBeUndefined();
		expect(toolCalls.map((call) => call.params?.name)).toEqual([
			"media_upload",
			"media_update",
			"media_upload",
		]);
	});

	it("reports a deduplicated alt update denied by upstream ownership rules", async () => {
		const ctx = nativeMcpCtx((call) =>
			call.params?.name === "media_upload"
				? mcpResult(call.id, {
						item: { id: "existing", alt: null },
						deduplicated: true,
					})
				: mcpResult(call.id, "[FORBIDDEN] Not owner", true),
		);

		const result = await mediaUpload(ctx, { ...pngUpload, alt: "Cover" });

		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("CMS_PARTIAL_FAILURE");
		expect(result.content[0]?.text).toContain("metadata update failed");
	});

	it("preserves caption on native base64 uploads through media_update", async () => {
		const toolCalls: McpCall[] = [];
		const ctx = nativeMcpCtx((call) => {
			toolCalls.push(call);
			return mcpResult(call.id, {
				item:
					call.params?.name === "media_upload"
						? { id: "media_url", filename: "cover.png" }
						: { id: "media_url", caption: "Remote caption" },
			});
		});

		const result = await mediaUpload(ctx, {
			...pngUpload,
			caption: "Remote caption",
		});

		expect(result.isError).toBeUndefined();
		expect(parsed(result)).toEqual({
			success: true,
			data: { item: { id: "media_url", caption: "Remote caption" } },
		});
		expect(toolCalls.map(({ params: { _meta, ...params } }) => params)).toEqual(
			[
				{
					name: "media_upload",
					arguments: {
						filename: "cover.png",
						base64: btoa("png"),
						contentType: "image/png",
					},
				},
				{
					name: "media_update",
					arguments: { id: "media_url", caption: "Remote caption" },
				},
			],
		);
	});

	it("falls back to the multipart REST route without a PAT and forwards empty metadata", async () => {
		const calls: unknown[] = [];
		const ctx = ctxWith(
			async (request) => {
				const seen = {
					method: request.method,
					path: new URL(request.url).pathname,
					contentType: request.headers.get("content-type"),
					internalAuth: request.headers.get("x-tedix-cms-internal-auth"),
				};
				if (request.method === "PUT") {
					calls.push({ ...seen, body: await request.json() });
					return Response.json({
						success: true,
						data: {
							item: {
								id: "media_1",
								filename: "cover.png",
								alt: "",
								caption: "",
							},
						},
					});
				}
				const file = (await request.formData()).get("file") as File;
				calls.push({
					...seen,
					file: { name: file.name, type: file.type, text: await file.text() },
				});
				return Response.json({
					success: true,
					data: { item: { id: "media_1", filename: "cover.png" } },
				});
			},
			{ internalAuthToken: "internal_secret" },
		);

		const result = await mediaUpload(ctx, {
			...pngUpload,
			alt: "",
			caption: "",
		});

		expect(result.isError).toBeUndefined();
		expect(parsed(result)).toEqual({
			success: true,
			data: {
				item: { id: "media_1", filename: "cover.png", alt: "", caption: "" },
			},
		});
		expect(calls).toEqual([
			{
				method: "POST",
				path: "/_emdash/api/media",
				contentType: expect.stringContaining("multipart/form-data; boundary="),
				internalAuth: "internal_secret",
				file: { name: "cover.png", type: "image/png", text: "png" },
			},
			{
				method: "PUT",
				path: "/_emdash/api/media/media_1",
				contentType: "application/json",
				internalAuth: "internal_secret",
				body: { alt: "", caption: "" },
			},
		]);
	});

	it("reports a partial failure when a REST upload with alt returns no media id", async () => {
		const methods: string[] = [];
		const ctx = ctxWith(
			(request) => {
				methods.push(request.method);
				return Response.json({
					success: true,
					data: { item: { filename: "cover.png" } },
				});
			},
			{ internalAuthToken: "internal_secret" },
		);

		const result = await mediaUpload(ctx, { ...pngUpload, alt: "Cover" });

		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("[CMS_PARTIAL_FAILURE]");
		expect(methods).toEqual(["POST"]);
	});

	it("does not replay a rejected human media upload with internal authority", async () => {
		const authAttempts: string[] = [];
		const ctx = ctxWith(
			(request) => {
				authAttempts.push(
					request.headers.get("cookie") ??
						request.headers.get("x-tedix-cms-internal-auth") ??
						"missing",
				);
				if (authAttempts.length === 1)
					return new Response("Authentication failed", { status: 401 });
				return Response.json({
					success: true,
					data: { item: { id: "media_internal" } },
				});
			},
			{
				forwardedAuth: "header.payload.signature",
				internalAuthToken: "internal_secret",
			},
		);

		const result = await mediaUpload(ctx, pngUpload);

		expect(result.isError).toBe(true);
		expect(authAttempts).toEqual(["DS=header.payload.signature"]);
	});

	it("does not mask a non-auth upload failure with another identity", async () => {
		let attempts = 0;
		const ctx = ctxWith(
			() => {
				attempts += 1;
				return new Response("Unsupported media type", { status: 415 });
			},
			{
				forwardedAuth: "header.payload.signature",
				internalAuthToken: "internal_secret",
			},
		);

		const result = await mediaUpload(ctx, {
			filename: "cover.exe",
			mimeType: "application/octet-stream",
			dataBase64: btoa("binary"),
		});

		expect(attempts).toBe(1);
		expect(result.isError).toBe(true);
		expect(result.content[0]?.text).toContain("415, auth=jwt");
	});

	it("fails closed when no tenant MCP bearer credential exists", async () => {
		const result = await callTenantMcpTool(
			{
				...baseContext,
				forwardedAuth: "aaa.bbb.ccc",
				internalAuthToken: "internal_secret",
			},
			"media_upload",
			{ filename: "cover.png", base64: btoa("png"), contentType: "image/png" },
		);

		expect(result.isError).toBe(true);
		expect(result.content[0]?.text.startsWith("[UNAUTHORIZED]")).toBe(true);
		expect(result.content[0]?.text).toContain(
			"run cms_provision_service_key first",
		);
	});
});

describe("callSandboxFreeCmsProxyTool", () => {
	it("only handles read-only operator tools", async () => {
		await expect(
			callSandboxFreeCmsProxyTool(baseContext, "theme_read_file", {}),
		).resolves.toBeNull();
	});

	it("routes content_list without a sandbox context", async () => {
		const seen: string[] = [];
		const ctx = ctxWith(
			(request) => {
				const url = new URL(request.url);
				seen.push(`${url.pathname}?${url.searchParams.toString()}`);
				return Response.json({
					data: { items: [{ id: "post_1", status: "published" }] },
				});
			},
			{ internalAuthToken: "internal_secret" },
		);

		const result = await callSandboxFreeCmsProxyTool(ctx, "content_list", {
			collection: "posts",
			status: "published",
			limit: 1,
		});

		expect(result?.isError).toBeUndefined();
		expect(parsed(result).data.items[0]).toMatchObject({ id: "post_1" });
		expect(seen).toEqual([
			"/_emdash/api/content/posts?status=published&limit=1",
		]);
	});
});
