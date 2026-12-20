import { Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { signMediaUrl } from "../lib/skill-media-url";
import {
	registerSkillMediaRoutes,
	skillMediaSecurityHeaders,
} from "./skill-media-routes";

const { getRunArtifact, resolveRunArtifactTenantScope } = vi.hoisted(() => ({
	getRunArtifact: vi.fn(),
	resolveRunArtifactTenantScope: vi.fn(async () => ({
		organizationId: "org-1",
	})),
}));
vi.mock("@tedix/db/queries/artifact-reads", () => ({
	getRunArtifact,
}));
vi.mock("@tedix/db/queries/artifact-scope", () => ({
	resolveRunArtifactTenantScope,
}));
vi.mock("@tedix/db/d1-client-factory", async (importOriginal) => ({
	...(await importOriginal<typeof import("@tedix/db/d1-client-factory")>()),
	d1ClientFactory: () => ({ createDbClient: () => ({}) }),
}));
vi.mock("@tedix/db/log-stores", () => ({
	configureLogStore: vi.fn(),
}));

const env = {
	SECRETS_MASTER_KEY: "test-media-signing-key",
} as CloudflareEnv;
const app = new Hono<{ Bindings: CloudflareEnv }>();
registerSkillMediaRoutes(app);

describe("signed skill-media paths", () => {
	beforeEach(() => {
		resolveRunArtifactTenantScope.mockClear();
		getRunArtifact.mockReset().mockResolvedValue({
			mimeType: "application/json",
			contentInline: JSON.stringify({
				value: { imageBase64: "SGVsbG8=", mimeType: "image/png" },
			}),
			contentR2Key: null,
		});
	});

	it.each([
		"outputs/chart#1.json",
		"outputs/chart%2F1.json",
		"outputs/chart%invalid.json",
	])("serves the exact artifact path %s", async (path) => {
		const { url } = await signMediaUrl({
			baseUrl: "https://media.example.test",
			secret: env.SECRETS_MASTER_KEY,
			runId: "run-1",
			path,
			nowMs: Date.now(),
		});
		const response = await app.request(url, undefined, env);
		expect(response.status).toBe(200);
		expect(await response.text()).toBe("Hello");
		expect(getRunArtifact).toHaveBeenCalledExactlyOnceWith(
			{},
			{ organizationId: "org-1" },
			"run-1",
			path,
		);
	});

	it("serves stored rendition bytes on a repeat request for the same width", async () => {
		const path = "outputs/chart.png";
		const sourceKey = `run-1/${path}`;
		getRunArtifact.mockResolvedValue({
			mimeType: "image/png",
			contentInline: null,
			contentR2Key: sourceKey,
		});
		const original = new Uint8Array([9, 8, 7, 6]);
		const rendition = new Uint8Array([1, 2, 3]);
		const objects = new Map<string, ArrayBuffer>([
			[sourceKey, original.buffer],
		]);
		const input = vi.fn(() => ({
			transform: () => ({
				output: async () => ({
					response: () =>
						new Response(rendition, {
							headers: { "Content-Type": "image/webp" },
						}),
				}),
			}),
		}));
		const mediaEnv = {
			...env,
			IMAGES: { input },
			SKILL_ARTIFACTS: {
				head: async () => ({ etag: "source-etag" }),
				get: async (key: string) => {
					const bytes = objects.get(key);
					return bytes ? new Response(bytes) : null;
				},
				put: async (key: string, bytes: ArrayBuffer) => {
					objects.set(key, bytes);
				},
			},
		} as CloudflareEnv;
		const { url } = await signMediaUrl({
			baseUrl: "https://media.example.test",
			secret: env.SECRETS_MASTER_KEY,
			runId: "run-1",
			path,
			nowMs: Date.now(),
		});
		const requestUrl = new URL(url);
		requestUrl.searchParams.set("w", "640");

		for (let request = 0; request < 2; request++) {
			const response = await app.request(requestUrl, undefined, mediaEnv);
			expect(response.status).toBe(200);
			expect(new Uint8Array(await response.arrayBuffer())).toEqual(rendition);
			expect(response.headers.get("Content-Type")).toBe("image/webp");
		}
		expect(input).toHaveBeenCalledTimes(1);
	});

	it("serves a CJK download name as an RFC 6266 filename* header", async () => {
		const { url } = await signMediaUrl({
			baseUrl: "https://media.example.test",
			secret: env.SECRETS_MASTER_KEY,
			runId: "run-1",
			path: "outputs/chart.json",
			downloadName: "報告書 (2026).png",
			nowMs: Date.now(),
		});
		const response = await app.request(url, undefined, env);
		expect(response.status).toBe(200);
		expect(response.headers.get("Content-Disposition")).toBe(
			`attachment; filename="___ (2026).png"; filename*=UTF-8''%E5%A0%B1%E5%91%8A%E6%9B%B8%20%282026%29.png`,
		);
	});

	it("rejects a changed filename before reading an artifact", async () => {
		const { url } = await signMediaUrl({
			baseUrl: "https://media.example.test",
			secret: env.SECRETS_MASTER_KEY,
			runId: "run-1",
			path: "outputs/chart#1.json",
			nowMs: Date.now(),
		});
		const swapped = new URL(url);
		swapped.pathname = "/skill-media/run-1/outputs/chart%232.json";
		const response = await app.request(swapped, undefined, env);
		expect(response.status).toBe(403);
		expect(getRunArtifact).not.toHaveBeenCalled();
		expect(resolveRunArtifactTenantScope).not.toHaveBeenCalled();
	});
});

describe("malformed stored MIME metadata", () => {
	const sign = (path: string) =>
		signMediaUrl({
			baseUrl: "https://media.example.test",
			secret: env.SECRETS_MASTER_KEY,
			runId: "run-1",
			path,
			nowMs: Date.now(),
		});

	it("answers 415, not a thrown response, when the media JSON mimeType breaks headers", async () => {
		getRunArtifact.mockResolvedValue({
			mimeType: "application/json",
			contentInline: JSON.stringify({
				value: {
					imageBase64: "SGVsbG8=",
					mimeType: "image/png\r\nSet-Cookie: session=evil",
				},
			}),
			contentR2Key: null,
		});
		const { url } = await sign("outputs/a.json");
		const response = await app.request(url, undefined, env);
		expect(response.status).toBe(415);
	});

	it("answers 415 when the stored R2 artifact mimeType breaks headers", async () => {
		getRunArtifact.mockResolvedValue({
			mimeType: "image/png\r\nSet-Cookie: session=evil",
			contentInline: null,
			contentR2Key: "run-1/outputs/generate-image.media",
		});
		const { url } = await sign("outputs/generate-image.media");
		const response = await app.request(url, undefined, {
			...env,
			SKILL_ARTIFACTS: {
				get: async () => new Response("image bytes"),
			},
		} as CloudflareEnv);
		expect(response.status).toBe(415);
	});
});

describe("skill media response headers", () => {
	it("never lets the browser second-guess the declared type", () => {
		expect(
			skillMediaSecurityHeaders("image/png")["X-Content-Type-Options"],
		).toBe("nosniff");
	});

	it("sandboxes every type that can carry script", () => {
		for (const type of [
			"IMAGE/SVG+XML; charset=utf-8",
			"text/html",
			"application/xhtml+xml",
			"image/unknown-future-type",
		]) {
			expect(
				skillMediaSecurityHeaders(type)["Content-Security-Policy"],
				type,
			).toBe("default-src 'none'; sandbox");
		}
	});
});
