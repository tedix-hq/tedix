import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	mock,
} from "bun:test";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import setupTestPostgres from "../../../packages/db/src/test/postgres-global-setup";
import type { OutboundProxyProps } from "../src/outbound-proxy";
import { priceVertexFlashImage } from "../src/vertex-image-pricing";

mock.module("cloudflare:workers", () => ({
	WorkerEntrypoint: class {},
}));

const { OutboundProxy } = await import("../src/outbound-proxy");
import {
	fetchHttpOnly,
	hostMatches,
	videoAssetKey,
} from "../src/outbound-helpers";

const SECRET = "platform-secret-fixture";
const SERVICE_ACCOUNT = '{"client_email":"a","private_key":"b"}';
const INTERNAL = "https://video-assets.tedix.internal";
const VERTEX_INFERENCE_URL =
	"https://aiplatform.googleapis.com/v1/publishers/google/models/m:generateContent";
const OWN_KEY = "own-google-key-fixture";
const originalFetch = globalThis.fetch;
let calls: Request[] = [];
let pending: Promise<unknown>[] = [];
let database: Awaited<ReturnType<typeof createMigratedPostgres>>;
let stopPostgres: (() => Promise<void>) | undefined;
beforeAll(async () => {
	stopPostgres = await setupTestPostgres();
	database = await createMigratedPostgres();
}, 120000);
afterAll(async () => {
	await database?.close();
	await stopPostgres?.();
});

function installFetch(response: () => Response = () => new Response("ok")) {
	calls = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		calls.push(new Request(input as RequestInfo, init));
		return response();
	}) as typeof fetch;
}

function proxy(
	props: OutboundProxyProps = { geminiApiKey: SECRET },
	env: object = {},
) {
	const instance = new OutboundProxy({} as never, {} as never);
	const waitUntil = (promise: Promise<unknown>) => pending.push(promise);
	Object.assign(instance, {
		ctx: { props, waitUntil },
		env: { ...env, CORE_DATABASE_URL: database.url },
	});
	return instance;
}

function post(url: string, body: unknown = {}) {
	return new Request(url, { method: "POST", body: JSON.stringify(body) });
}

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
	return { env: { API_SERVICE: api }, admissions, usage };
}

beforeEach(() => {
	pending = [];
	installFetch();
});

it("prices Vertex image and text output at their separate rates", () => {
	const usage = {
		promptTokenCount: 122,
		candidatesTokenCount: 1300,
		totalTokenCount: 1422,
		candidatesTokensDetails: [
			{ modality: "IMAGE", tokenCount: 1290 },
			{ modality: "TEXT", tokenCount: 10 },
		],
	};
	expect(priceVertexFlashImage(usage)).toEqual({
		costUsd: 0.038762,
		rateVersionId: "vertex-list:gemini-2.5-flash-image:global:2026-12-20",
	});
	expect(
		priceVertexFlashImage({ ...usage, candidatesTokensDetails: undefined }),
	).toBeNull();
	expect(
		priceVertexFlashImage({
			...usage,
			candidatesTokenCount: 1290,
			totalTokenCount: 1412,
		}),
	).toBeNull();
});
afterEach(() => {
	globalThis.fetch = originalFetch;
});

describe("outbound helpers", () => {
	it("hostMatches accepts only the exact host and true subdomains", () => {
		expect(hostMatches("example.com", "example.com")).toBe(true);
		expect(hostMatches("a.b.example.com", "example.com")).toBe(true);
		for (const host of [
			"evil-example.com",
			"example.com.evil.com",
			"xexample.com",
			"example.com.",
			"EXAMPLE.com",
			"",
		])
			expect(hostMatches(host, "example.com"), host).toBe(false);
	});

	it("videoAssetKey never collides across organizations", () => {
		expect(videoAssetKey("org_a", "asset-1")).not.toBe(
			videoAssetKey("org_b", "asset-1"),
		);
	});

	it("fetchHttpOnly closes and rejects an upstream websocket upgrade", async () => {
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
		for (const headers of [
			{ upgrade: "websocket" },
			{ "sec-websocket-key": "abc" },
		])
			await expect(
				proxy().fetch(new Request("https://example.com/", { headers })),
			).rejects.toThrow("WORKFLOW_WEBSOCKET_DISABLED");
		expect(calls).toHaveLength(0);
	});

	it("never pays a Gemini API call with Tedix's credential", async () => {
		const response = await proxy().fetch(
			post(
				"https://generativelanguage.googleapis.com/v1beta/models/m:generateContent",
			),
		);
		expect(response.status).toBe(403);
		expect(calls).toHaveLength(0);
	});

	it("runs a generative call on the organization's own Google key and records it against that key", async () => {
		installFetch(() =>
			Response.json({
				usageMetadata: { promptTokenCount: 120, candidatesTokenCount: 30 },
			}),
		);
		const { env, admissions, usage } = ownKeyApi();
		const response = await proxy(
			{
				geminiApiKey: SECRET,
				googleServiceAccountKey: SERVICE_ACCOUNT,
				organizationId: "org_a",
				tediId: "tedi-1",
				runId: "run-1",
			},
			env,
		).fetch(post(`${VERTEX_INFERENCE_URL}?alt=sse&key=tenant`));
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
				tediId: "tedi-1",
				runId: "run-1",
				success: true,
				tokens: { inputTokens: 120, outputTokens: 30 },
			}),
		]);
	});

	it("makes a workspace picture on the organization's own Google key and counts one image", async () => {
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
			}),
		);
		const { env, usage } = ownKeyApi();
		const response = await proxy(
			{ organizationId: "org_a", runId: "turn-1" },
			env,
		).fetch(
			post(`${INTERNAL}/generate-workspace-image`, {
				prompt: "A red bicycle",
				aspectRatio: "16:9",
			}),
		);
		await Promise.all(pending);
		expect(await response.json()).toMatchObject({
			mimeType: "image/png",
			dataBase64: "iVBORw0KGgo=",
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]!.headers.get("x-goog-api-key")).toBe(OWN_KEY);
		expect(usage).toEqual([
			expect.objectContaining({
				organizationId: "org_a",
				runId: "turn-1",
				usageKind: "image_generation",
				usageQuantity: 1,
			}),
		]);
	});

	it("keeps a Veo operation on the own key it started on, from submit to poll", async () => {
		const { env, admissions, usage } = ownKeyApi();
		const props = { organizationId: "org_a" };
		const model = "veo-3.1-generate-001";
		installFetch(() =>
			Response.json({ name: `models/${model}/operations/op-1` }),
		);
		const submit = await proxy(props, env).fetch(
			post(`${INTERNAL}/submit-vertex-veo-background`, {
				model,
				prompt: "a calm studio backdrop",
			}),
		);
		await Promise.all(pending);
		const receipt = (await submit.json()) as { operationName: string };
		expect(receipt).toMatchObject({
			operationName: `tedix-key:key/google:models/${model}/operations/op-1`,
			payer: "tenant",
		});
		expect(calls[0]!.headers.get("x-goog-api-key")).toBe(OWN_KEY);
		expect(usage).toEqual([
			expect.objectContaining({ providerKeyId: "key/google" }),
		]);

		installFetch(() => Response.json({ done: true }));
		const poll = await proxy(props, env).fetch(
			post(`${INTERNAL}/poll-vertex-veo`, {
				model,
				operationName: receipt.operationName,
			}),
		);
		expect(await poll.json()).toEqual({ done: true });
		expect(admissions.at(-1)).toEqual({
			organizationId: "org_a",
			model,
			pin: "key/google",
		});
		expect(calls[0]!.url).toBe(
			`https://generativelanguage.googleapis.com/v1beta/models/${model}/operations/op-1`,
		);
		expect(calls[0]!.headers.get("x-goog-api-key")).toBe(OWN_KEY);
		// Reading an operation adds no ledger row.
		expect(usage).toHaveLength(1);

		// A key that can no longer continue it never hands the poll to Tedix.
		installFetch();
		const refused = await proxy(props, env).fetch(
			post(`${INTERNAL}/poll-vertex-veo`, {
				model,
				operationName: `tedix-key:key/google-old:models/${model}/operations/op-1`,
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
		])
			await proxy().fetch(
				post(`https://${host}/v1/publishers/google/models/m:generateContent`),
			);
		expect(calls.map((call) => call.headers.get("x-goog-api-key"))).toEqual([
			SECRET,
			SECRET,
			SECRET,
		]);
	});

	it("forwards non-provider hosts without any platform credential", async () => {
		const targets = [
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
		const platform = proxy({
			geminiApiKey: SECRET,
			googleServiceAccountKey: SERVICE_ACCOUNT,
		});
		for (const target of targets) await platform.fetch(new Request(target));
		expect(calls).toHaveLength(targets.length);
		for (const call of calls) {
			expect(call.headers.has("x-goog-api-key"), call.url).toBe(false);
			expect(call.headers.has("authorization"), call.url).toBe(false);
			expect(call.url).not.toContain(SECRET);
		}
	});

	it("does not inject when the platform has no key configured", async () => {
		await proxy({}).fetch(
			new Request("https://generativelanguage.googleapis.com/v1"),
		);
		expect(calls[0]!.headers.has("x-goog-api-key")).toBe(false);
	});

	it("rejects gate verification without an organization or with a cross-tenant id (400, no fetch)", async () => {
		const gate = `${INTERNAL}/verify-product-keyframe-gate`;
		const missingOrg = await proxy({}).fetch(post(gate, { gateId: "x" }));
		const crossTenant = await proxy({ organizationId: "org_a" }).fetch(
			post(gate, {
				gateId: "../../org_b/x",
				receiptSha256: "z",
				productContext: "p",
			}),
		);
		expect(missingOrg.status).toBe(400);
		expect(crossTenant.status).toBe(400);
		expect(calls).toHaveLength(0);
	});

	it("rejects malformed reference-image base64 before provider fetch", async () => {
		const response = await proxy({
			googleServiceAccountKey: "configured",
			organizationId: "org_a",
			vertexVideoEndpoint: "https://us-central1-aiplatform.googleapis.com/v1",
		}).fetch(
			post(`${INTERNAL}/judge-video-render`, {
				r2Key: "video-renders/org_a/render-1/output.mp4",
				productContext: "product",
				referenceImages: [{ mimeType: "image/png", data: "A==" }],
			}),
		);
		expect(response.status).toBe(400);
		expect(calls).toHaveLength(0);
	});

	it("refuses an oversized Vertex request body before dispatch (413)", async () => {
		const response = await proxy().fetch(
			new Request(VERTEX_INFERENCE_URL, {
				method: "POST",
				body: "x".repeat(26_000_000),
			}),
		);
		expect(response.status).toBe(413);
		expect(calls).toHaveLength(0);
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
		const cases: [OutboundProxyProps, [string, string][]][] = [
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

	it("never echoes service-account key content in thrown errors", async () => {
		const inference = () => post(VERTEX_INFERENCE_URL);
		const malformed = await proxy({
			googleServiceAccountKey: `{"private_key":"${SECRET}" nope`,
		})
			.fetch(inference())
			.then(
				() => "",
				(error: unknown) => String(error),
			);
		expect(malformed).not.toBe("");
		expect(malformed).not.toContain(SECRET);
		await expect(
			proxy({
				googleServiceAccountKey: JSON.stringify({ client_email: "a@b.c" }),
			}).fetch(inference()),
		).rejects.toThrow("missing client_email or private_key");
		expect(calls).toHaveLength(0);
	});
});
