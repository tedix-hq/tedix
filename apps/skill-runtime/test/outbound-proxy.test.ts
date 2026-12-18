import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";

mock.module("cloudflare:workers", () => ({
	WorkerEntrypoint: class {},
}));

const { OutboundProxy } = await import("../src/outbound-proxy");
import {
	fetchHttpOnly,
	hostMatches,
	videoAssetKey,
} from "../src/outbound-helpers";

type Props = {
	geminiApiKey?: string | null;
	googleServiceAccountKey?: string | null;
	organizationId?: string | null;
	vertexVideoEndpoint?: string | null;
};

const SECRET = "platform-secret-fixture";
const GATE_URL =
	"https://video-assets.tedix.internal/verify-product-keyframe-gate";
const VERTEX_INFERENCE_URL =
	"https://aiplatform.googleapis.com/v1/publishers/google/models/m:generateContent";
const originalFetch = globalThis.fetch;
let calls: Request[] = [];

function installFetch(response: () => Response = () => new Response("ok")) {
	calls = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		calls.push(new Request(input as RequestInfo, init));
		return response();
	}) as typeof fetch;
}

function proxy(props: Props = { geminiApiKey: SECRET }, env: object = {}) {
	const instance = new OutboundProxy({} as never, {} as never);
	Object.assign(instance, { ctx: { props, waitUntil }, env });
	return instance;
}

let pending: Promise<unknown>[] = [];
const waitUntil = (promise: Promise<unknown>) => pending.push(promise);

const OWN_KEY = "own-google-key-fixture";
/** apps/api as an organization with its own Google key on Settings > Providers. */
function ownKeyApi() {
	const admissions: unknown[] = [];
	const usage: Array<Record<string, unknown>> = [];
	const api = {
		async admitSkillMediaProvider(input: { pin?: string | null }) {
			admissions.push(input);
			return input.pin && input.pin !== "key/google"
				? {
						allowed: false,
						code: "provider_key_unavailable",
						message: "key gone",
					}
				: {
						allowed: true,
						payer: "tenant",
						providerKeyId: "key/google",
						apiKey: OWN_KEY,
					};
		},
		async recordSkillMediaKeyUsage(row: Record<string, unknown>) {
			usage.push(row);
		},
	};
	return { api, admissions, usage };
}

beforeEach(() => installFetch());
afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe("hostMatches", () => {
	it("matches the exact host and true subdomains", () => {
		expect(hostMatches("example.com", "example.com")).toBe(true);
		expect(hostMatches("a.b.example.com", "example.com")).toBe(true);
	});

	it("refuses look-alike, prefix, trailing-dot and case-variant hosts", () => {
		expect(hostMatches("evil-example.com", "example.com")).toBe(false);
		expect(hostMatches("example.com.evil.com", "example.com")).toBe(false);
		expect(hostMatches("xexample.com", "example.com")).toBe(false);
		expect(hostMatches("example.com.", "example.com")).toBe(false);
		// Callers lowercase first; the helper itself is case-sensitive.
		expect(hostMatches("EXAMPLE.com", "example.com")).toBe(false);
		expect(hostMatches("", "example.com")).toBe(false);
	});
});

describe("videoAssetKey", () => {
	it("is tenant-scoped: two organizations never collide", () => {
		const a = videoAssetKey("org_a", "asset-1");
		const b = videoAssetKey("org_b", "asset-1");
		expect(a).not.toBe(b);
		expect(a).toBe("video-assets/org_a/asset-1/source.mp4");
	});
});

describe("fetchHttpOnly", () => {
	it("closes and rejects an upstream websocket upgrade", async () => {
		const close = mock(() => {});
		installFetch(() => ({ webSocket: { close } }) as unknown as Response);
		await expect(
			fetchHttpOnly(new Request("https://example.com/")),
		).rejects.toThrow("WORKFLOW_WEBSOCKET_DISABLED");
		expect(close).toHaveBeenCalled();
	});
});

describe("OutboundProxy.fetch", () => {
	it("refuses websocket upgrades without any upstream fetch", async () => {
		await expect(
			proxy().fetch(
				new Request("https://generativelanguage.googleapis.com/ws", {
					headers: { upgrade: "websocket" },
				}),
			),
		).rejects.toThrow("WORKFLOW_WEBSOCKET_DISABLED");
		await expect(
			proxy().fetch(
				new Request("https://example.com/", {
					headers: { "sec-websocket-key": "abc" },
				}),
			),
		).rejects.toThrow("WORKFLOW_WEBSOCKET_DISABLED");
		expect(calls).toHaveLength(0);
	});

	it("never pays a Gemini API call with Tedix's credential", async () => {
		const response = await proxy().fetch(
			new Request(
				"https://generativelanguage.googleapis.com/v1beta/models/m:generateContent",
				{ method: "POST", body: "{}" },
			),
		);
		expect(response.status).toBe(403);
		expect(calls).toHaveLength(0);
	});

	it("runs a generative call on the organization's own Google key and records it against that key", async () => {
		pending = [];
		installFetch(() =>
			Response.json({
				usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30 },
			}),
		);
		const { api, admissions, usage } = ownKeyApi();
		const props = {
			geminiApiKey: SECRET,
			googleServiceAccountKey: '{"client_email":"a","private_key":"b"}',
			organizationId: "org_a",
			tediId: "tedi-1",
			runId: "run-1",
		};
		const response = await proxy(props, { API_SERVICE: api }).fetch(
			new Request(`${VERTEX_INFERENCE_URL}?alt=sse&key=tenant`, {
				method: "POST",
				body: JSON.stringify({ contents: [] }),
			}),
		);
		await Promise.all(pending);
		expect(response.ok).toBe(true);
		expect(admissions).toEqual([
			{ organizationId: "org_a", model: "m", pin: null },
		]);
		// The Vertex call moves to the Gemini API: no platform credential signs it.
		expect(calls).toHaveLength(1);
		const url = new URL(calls[0]!.url);
		expect(url.origin + url.pathname).toBe(
			"https://generativelanguage.googleapis.com/v1beta/models/m:generateContent",
		);
		expect(url.searchParams.get("alt")).toBe("sse");
		expect(url.searchParams.has("key")).toBe(false);
		expect(calls[0]!.headers.get("x-goog-api-key")).toBe(OWN_KEY);
		expect(calls[0]!.headers.has("authorization")).toBe(false);
		expect(calls[0]!.redirect).toBe("manual");
		expect(usage).toEqual([
			expect.objectContaining({
				organizationId: "org_a",
				providerKeyId: "key/google",
				model: "m",
				tediId: "tedi-1",
				runId: "run-1",
				success: true,
				tokens: { inputTokens: 120, outputTokens: 30 },
			}),
		]);
	});

	it("makes a workspace picture on the organization's own Google key and counts one image", async () => {
		pending = [];
		installFetch(() =>
			Response.json({
				candidates: [
					{
						content: {
							parts: [
								{ text: "Here it is" },
								{ inlineData: { mimeType: "image/png", data: "iVBORw0KGgo=" } },
							],
						},
					},
				],
				usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 1290 },
			}),
		);
		const { api, usage } = ownKeyApi();
		const response = await proxy(
			{ organizationId: "org_a", runId: "turn-1" },
			{ API_SERVICE: api },
		).fetch(
			new Request("https://video-assets.tedix.internal/generate-workspace-image", {
				method: "POST",
				body: JSON.stringify({ prompt: "A red bicycle", aspectRatio: "16:9" }),
			}),
		);
		await Promise.all(pending);
		expect(await response.json()).toEqual({
			mimeType: "image/png",
			dataBase64: "iVBORw0KGgo=",
			model: expect.any(String),
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]!.headers.get("x-goog-api-key")).toBe(OWN_KEY);
		const sent = (await calls[0]!.json()) as {
			generationConfig: { imageConfig: unknown };
		};
		expect(sent.generationConfig.imageConfig).toEqual({ aspectRatio: "16:9" });
		expect(usage).toEqual([
			expect.objectContaining({
				organizationId: "org_a",
				runId: "turn-1",
				usageKind: "image_generation",
				usageUnit: "images",
				usageQuantity: 1,
				success: true,
			}),
		]);
	});

	it("keeps a Veo operation on the own key it started on, from submit to poll", async () => {
		pending = [];
		const { api, admissions, usage } = ownKeyApi();
		const props = { organizationId: "org_a" };
		installFetch(() =>
			Response.json({ name: "models/veo-3.1-generate-001/operations/op-1" }),
		);
		const submit = await proxy(props, { API_SERVICE: api }).fetch(
			new Request(
				"https://video-assets.tedix.internal/submit-vertex-veo-background",
				{
					method: "POST",
					body: JSON.stringify({
						model: "veo-3.1-generate-001",
						prompt: "a calm studio backdrop",
					}),
				},
			),
		);
		await Promise.all(pending);
		const receipt = (await submit.json()) as {
			operationName: string;
			payer: string;
		};
		expect(receipt).toMatchObject({
			operationName:
				"tedix-key:key/google:models/veo-3.1-generate-001/operations/op-1",
			payer: "tenant",
		});
		expect(calls[0]!.url).toBe(
			"https://generativelanguage.googleapis.com/v1beta/models/veo-3.1-generate-001:predictLongRunning",
		);
		expect(calls[0]!.headers.get("x-goog-api-key")).toBe(OWN_KEY);
		expect(usage).toEqual([
			expect.objectContaining({
				providerKeyId: "key/google",
				usageUnit: "seconds",
				usageQuantity: 8,
			}),
		]);

		installFetch(() => Response.json({ done: true }));
		const poll = await proxy(props, { API_SERVICE: api }).fetch(
			new Request("https://video-assets.tedix.internal/poll-vertex-veo", {
				method: "POST",
				body: JSON.stringify({
					model: "veo-3.1-generate-001",
					operationName: receipt.operationName,
				}),
			}),
		);
		expect(await poll.json()).toEqual({ done: true });
		expect(admissions.at(-1)).toEqual({
			organizationId: "org_a",
			model: "veo-3.1-generate-001",
			pin: "key/google",
		});
		expect(calls[0]!.method).toBe("GET");
		expect(calls[0]!.url).toBe(
			"https://generativelanguage.googleapis.com/v1beta/models/veo-3.1-generate-001/operations/op-1",
		);
		expect(calls[0]!.headers.get("x-goog-api-key")).toBe(OWN_KEY);
		// Reading an operation adds no ledger row.
		expect(usage).toHaveLength(1);

		// A key that can no longer continue it never hands the poll to Tedix.
		installFetch();
		const refused = await proxy(props, { API_SERVICE: api }).fetch(
			new Request("https://video-assets.tedix.internal/poll-vertex-veo", {
				method: "POST",
				body: JSON.stringify({
					model: "veo-3.1-generate-001",
					operationName:
						"tedix-key:key/google-old:models/veo-3.1-generate-001/operations/op-1",
				}),
			}),
		);
		expect(refused.status).toBe(403);
		expect(calls).toHaveLength(0);
	});

	it("keeps a tenant-supplied x-goog-api-key instead of overriding it", async () => {
		await proxy().fetch(
			new Request("https://generativelanguage.googleapis.com/v1/models", {
				headers: { "x-goog-api-key": "tenant-key" },
			}),
		);
		expect(calls[0]!.headers.get("x-goog-api-key")).toBe("tenant-key");
	});

	it("injects the key for Vertex global and regional hosts", async () => {
		for (const host of [
			"aiplatform.googleapis.com",
			"us-central1-aiplatform.googleapis.com",
			"UPPER.aiplatform.googleapis.com",
		]) {
			await proxy().fetch(
				new Request(
					`https://${host}/v1/publishers/google/models/m:generateContent`,
					{ method: "POST", body: "{}" },
				),
			);
		}
		expect(calls).toHaveLength(3);
		for (const call of calls)
			expect(call.headers.get("x-goog-api-key")).toBe(SECRET);
	});

	const nonAllowed = [
		"https://example.com/",
		"https://generativelanguage.googleapis.com.evil.com/v1",
		"https://evilgenerativelanguage.googleapis.com/v1",
		"https://aiplatform.googleapis.com.evil.com/v1",
		"https://aiplatform-googleapis.com/v1",
		"https://generativelanguage.googleapis.com@evil.com/v1",
		"https://evil.com/generativelanguage.googleapis.com?key=1",
		// A trailing dot is a distinct hostname string: fail closed, no secret.
		"https://generativelanguage.googleapis.com./v1",
		"http://localhost:8787/",
	];
	for (const target of nonAllowed) {
		it(`forwards ${target} without any platform credential`, async () => {
			await proxy({
				geminiApiKey: SECRET,
				googleServiceAccountKey: '{"client_email":"a","private_key":"b"}',
			}).fetch(new Request(target, { headers: { "x-tenant": "1" } }));
			expect(calls).toHaveLength(1);
			expect(calls[0]!.headers.has("x-goog-api-key")).toBe(false);
			expect(calls[0]!.headers.has("authorization")).toBe(false);
			expect(calls[0]!.url).not.toContain(SECRET);
		});
	}

	it("does not inject when the platform has no key configured", async () => {
		await proxy({}).fetch(
			new Request("https://generativelanguage.googleapis.com/v1"),
		);
		expect(calls[0]!.headers.has("x-goog-api-key")).toBe(false);
	});

	it("rejects the internal gate endpoint without an organization (400, no fetch)", async () => {
		const response = await proxy({}).fetch(
			new Request(GATE_URL, {
				method: "POST",
				body: JSON.stringify({ gateId: "x" }),
			}),
		);
		expect(response.status).toBe(400);
		expect(calls).toHaveLength(0);
	});

	it("rejects malformed gate verification input (400)", async () => {
		const response = await proxy({ organizationId: "org_a" }).fetch(
			new Request(GATE_URL, {
				method: "POST",
				body: JSON.stringify({
					gateId: "../../org_b/x",
					receiptSha256: "z",
					productContext: "p",
				}),
			}),
		);
		expect(response.status).toBe(400);
	});

	it("rejects malformed reference-image base64 before provider fetch", async () => {
		const response = await proxy({
			googleServiceAccountKey: "configured",
			organizationId: "org_a",
			vertexVideoEndpoint: "https://us-central1-aiplatform.googleapis.com/v1",
		}).fetch(
			new Request("https://video-assets.tedix.internal/judge-video-render", {
				method: "POST",
				body: JSON.stringify({
					r2Key: "video-renders/org_a/render-1/output.mp4",
					productContext: "product",
					referenceImages: [{ mimeType: "image/png", data: "A==" }],
				}),
			}),
		);

		expect(response.status).toBe(400);
		expect(await response.json()).toEqual({
			error: "reference image 1 is not valid base64",
		});
		expect(calls).toHaveLength(0);
	});

	it("refuses an oversized Vertex request body before dispatch (413)", async () => {
		const response = await proxy().fetch(
			new Request(
				"https://aiplatform.googleapis.com/v1/models/m:generateContent",
				{ method: "POST", body: "x".repeat(26_000_000) },
			),
		);
		expect(response.status).toBe(413);
		expect(calls).toHaveLength(0);
	});

	it("still forwards a bounded Vertex body through the governed path", async () => {
		const response = await proxy().fetch(
			new Request(
				"https://aiplatform.googleapis.com/v1/models/m:generateContent",
				{ method: "POST", body: JSON.stringify({ contents: [] }) },
			),
		);
		expect(await response.text()).toBe("ok");
		expect(calls).toHaveLength(1);
		expect(calls[0]!.headers.get("x-goog-api-key")).toBe(SECRET);
	});

	it("refuses the platform credential for Vertex calls that are not model inference", async () => {
		const serviceAccount = JSON.stringify({ project_id: "platform-project" });
		const refused: [string, string][] = [
			["GET", "https://aiplatform.googleapis.com/v1/publishers/google/models"],
			[
				"DELETE",
				"https://us-central1-aiplatform.googleapis.com/v1/projects/platform-project/locations/us-central1/endpoints/1",
			],
			[
				"POST",
				"https://us-central1-aiplatform.googleapis.com/v1/projects/platform-project/locations/us-central1/batchPredictionJobs",
			],
			["GET", VERTEX_INFERENCE_URL],
			[
				"POST",
				`${VERTEX_INFERENCE_URL}/../../../../projects/p/locations/l/datasets`,
			],
		];
		const otherProject: [string, string] = [
			"POST",
			"https://us-central1-aiplatform.googleapis.com/v1/projects/other-project/locations/us-central1/publishers/google/models/m:generateContent",
		];
		const cases: [Props, [string, string][]][] = [
			[{ googleServiceAccountKey: serviceAccount }, [...refused, otherProject]],
			[{ geminiApiKey: SECRET }, refused],
		];
		for (const [props, requests] of cases) {
			for (const [method, target] of requests) {
				const response = await proxy(props).fetch(
					new Request(target, {
						method,
						body: method === "POST" ? "{}" : undefined,
					}),
				);
				expect(response.status, `${method} ${target}`).toBe(403);
			}
		}
		expect(calls).toHaveLength(0);
	});

	it("does not sign a non-inference Vertex call when the skill sends a placeholder credential", async () => {
		const target =
			"https://aiplatform.googleapis.com/v1/projects/p/locations/l/datasets";
		await proxy({ geminiApiKey: SECRET }).fetch(
			new Request(target, { headers: { authorization: "Bearer placeholder" } }),
		);
		await proxy({
			googleServiceAccountKey: JSON.stringify({ project_id: "p" }),
		}).fetch(
			new Request(target, { headers: { "x-goog-api-key": "placeholder" } }),
		);
		expect(calls).toHaveLength(2);
		expect(calls[0]!.headers.get("authorization")).toBe("Bearer placeholder");
		expect(calls[0]!.headers.get("x-goog-api-key")).toBeNull();
		expect(calls[1]!.headers.get("x-goog-api-key")).toBe("placeholder");
		expect(calls[1]!.headers.get("authorization")).toBeNull();
	});

	describe("secrets in thrown errors", () => {
		it("a malformed service-account key does not echo its content", async () => {
			const bad = `{"private_key":"${SECRET}" nope`;
			let message = "";
			try {
				await proxy({ googleServiceAccountKey: bad }).fetch(
					new Request(VERTEX_INFERENCE_URL, { method: "POST", body: "{}" }),
				);
			} catch (error) {
				message = error instanceof Error ? error.message : String(error);
			}
			expect(message).not.toBe("");
			expect(message).not.toContain(SECRET);
		});

		it("a service account missing fields names only the env var", async () => {
			await expect(
				proxy({
					googleServiceAccountKey: JSON.stringify({ client_email: "a@b.c" }),
				}).fetch(
					new Request(VERTEX_INFERENCE_URL, { method: "POST", body: "{}" }),
				),
			).rejects.toThrow("missing client_email or private_key");
			expect(calls).toHaveLength(0);
		});
	});
});
