vi.mock("@tedix/db/queries/data-residency", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/data-residency")>()),
	getOrganizationResidencyPolicy: vi.fn().mockResolvedValue(null),
}));
import type { DatabaseSync } from "node:sqlite";
import {
	beforeEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import { createDbClient } from "@tedix/db/client";
import { suspendBrowserAgentSeat } from "@tedix/db/queries/organization-members";
import { organizationMembers } from "@tedix/db/schema/organization-members";
import { organizations } from "@tedix/db/schema/organizations";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { Hono } from "hono";
import { registerKernelRoutes } from "../http/kernel-routes";
import { handleKernelVoiceTranscription } from "./voice-transcription-route";
import { mintKernelWsToken } from "./ws-token";
const transcribe = vi.hoisted(() => vi.fn());
const policy = vi.hoisted(() => vi.fn());
vi.mock("@tedix/voice/stt", async (original) => ({
	...(await original<typeof import("@tedix/voice/stt")>()),
	transcribeAudioAttachment: transcribe,
}));
vi.mock("@tedix/db/queries/runner-policy", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getOrganizationRunnerPolicy: policy,
}));
vi.mock("@tedix/db/queries/organization-secrets", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getOrgSecret: async () => ({ encryptedValue: "sealed" }),
}));
vi.mock("@tedix/db/utils/secrets-encryption", async (original) => ({
	...(await original<Record<string, unknown>>()),
	decryptSecret: async () => "fictional-azure-key",
}));
const ORG = "11111111-2222-3333-4444-555555555555",
	KEY = "test-key";
let env: CloudflareEnv;
let sqlite: DatabaseSync;
const URL = "https://api.tedix.dev/kernel/voice/transcribe";
const { transcribeAudioAttachment: actualTranscribe } =
	await vi.importActual<typeof import("@tedix/voice/stt")>("@tedix/voice/stt");
beforeEach(async () => {
	vi.resetAllMocks();
	transcribe.mockResolvedValue({ text: "dictated text" });
	policy.mockResolvedValue({});
	// No governed voice rate is published in this database.
	sqlite = createMigratedSqlite({ foreignKeys: false });
	onTestFinished(() => sqlite.close());
	env = {
		DB: createD1Facade(sqlite),
		PLATFORM_SERVICE_TOKEN: KEY,
		SECRETS_MASTER_KEY: "fictional-master-key",
		TEDIX_BILLING_SETTLEMENT_MODE: "external",
		AI_GATEWAY_ACCOUNT_ID: "acct",
		AI: {
			run: vi.fn(async () => ({ text: "from tedix", words: [{ end: 1 }] })),
		},
	} as unknown as CloudflareEnv;
	const db = createDbClient(env.DB);
	await db.insert(organizations).values({
		id: ORG,
		name: "Fictional team",
		slug: "fictional-team",
	});
	await db.insert(organizationMembers).values([
		{
			id: "seat",
			organizationId: ORG,
			userId: "seat-user",
			descopeUserId: "user",
			email: "seat@example.test",
			kind: "browser_agent",
			representedUserId: "owner-user",
			role: "member",
			status: "active",
		},
		{
			id: "owner",
			organizationId: ORG,
			userId: "owner-user",
			descopeUserId: "owner-provider",
			email: "owner@example.test",
			kind: "human",
			role: "owner",
			status: "active",
		},
	]);
});
async function upload(file?: File) {
	const { token } = await mintKernelWsToken({
		organizationId: ORG,
		descopeUserId: "user",
		platformServiceToken: KEY,
	});
	const form = new FormData();
	if (file) form.set("file", file);
	return new Request(URL, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"X-Kernel-Organization-Id": "spoofed",
		},
		body: form,
	});
}
describe("voice transcription", () => {
	it("denies a token minted before seat suspension before parsing audio", async () => {
		const request = await upload(new File(["audio"], "clip.webm"));
		const read = vi.spyOn(request.body!, "getReader");
		await suspendBrowserAgentSeat(createDbClient(env.DB), {
			organizationId: ORG,
			memberId: "seat",
			actorUserId: "owner-user",
		});
		expect((await handleKernelVoiceTranscription(request, env)).status).toBe(
			403,
		);
		expect(read).not.toHaveBeenCalled();
		expect(transcribe).not.toHaveBeenCalled();
	});
	it.each([
		["DELETE FROM organization_members WHERE id = 'seat'", 403],
		["DROP TABLE organization_members", 503],
	])("denies unavailable membership authority: %s", async (change, status) => {
		const request = await upload(new File(["audio"], "clip.webm"));
		const read = vi.spyOn(request.body!, "getReader");
		sqlite.exec(change);
		expect((await handleKernelVoiceTranscription(request, env)).status).toBe(
			status,
		);
		expect(read).not.toHaveBeenCalled();
		expect(transcribe).not.toHaveBeenCalled();
	});
	it("authenticates before parsing or forwarding audio", async () => {
		expect(
			(
				await handleKernelVoiceTranscription(
					new Request(URL, { method: "POST", body: "invalid" }),
					env,
				)
			).status,
		).toBe(401);
		expect(transcribe).not.toHaveBeenCalled();
	});
	const app = new Hono<{ Bindings: CloudflareEnv }>();
	registerKernelRoutes(app);

	it.each(["declared", "streamed", "understated"])(
		"rejects an oversized %s body before parsing the form",
		async (sizeSource) => {
			const { headers } = await upload();
			if (sizeSource === "declared")
				headers.set("content-length", String(26 * 1024 * 1024));
			if (sizeSource === "understated") headers.set("content-length", "1");

			const chunk = new Uint8Array(1024 * 1024);
			let chunksSent = 0;
			const cancel = vi.fn();
			const init: RequestInit & { duplex: "half" } = {
				method: "POST",
				headers,
				duplex: "half",
				body: new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							chunksSent++;
							controller.enqueue(chunk);
							if (chunksSent === 30) controller.close();
						},
						cancel,
					},
					{ highWaterMark: 0 },
				),
			};
			const request = new Request(URL, init);
			const requestParse = vi.spyOn(Request.prototype, "formData");
			const responseParse = vi.spyOn(Response.prototype, "formData");
			onTestFinished(() => {
				requestParse.mockRestore();
				responseParse.mockRestore();
			});

			const response = await app.fetch(request, env);
			expect(response.status).toBe(413);
			expect(await response.json()).toEqual({
				error: "Audio recording is too large",
			});
			expect(requestParse).not.toHaveBeenCalled();
			expect(responseParse).not.toHaveBeenCalled();
			expect(transcribe).not.toHaveBeenCalled();
			expect(chunksSent).toBe(sizeSource === "declared" ? 0 : 26);
			if (sizeSource !== "declared") expect(cancel).toHaveBeenCalledOnce();
		},
	);

	it("uses canonical authenticated organization for gateway metadata", async () => {
		const response = await app.fetch(
			await upload(new File(["audio"], "clip.webm", { type: "audio/webm" })),
			env,
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ text: "dictated text" });
		expect(transcribe).toHaveBeenCalledWith(
			env,
			expect.objectContaining({
				type: "audio",
				fileName: "clip.webm",
				mimeType: "audio/webm",
			}),
			{
				gatewayMetadata: { orgId: ORG, source: "composer-dictation" },
				billing: expect.objectContaining({ admit: expect.any(Function) }),
			},
		);
	});
	it("admits managed dictation against the organization's credits", async () => {
		env.TEDIX_BILLING_SETTLEMENT_MODE = "managed";
		transcribe.mockImplementationOnce(actualTranscribe);
		const response = await handleKernelVoiceTranscription(
			await upload(new File(["audio"], "clip.webm", { type: "audio/webm" })),
			env,
		);
		expect(response.status).toBe(403);
		expect(await response.json()).toEqual({
			error: "Inference blocked by billing policy: pricing_unavailable",
			code: "pricing_unavailable",
		});
		expect(env.AI.run).not.toHaveBeenCalled();
	});
	describe("on the organization's Providers", () => {
		const ownAzure = (extra: Record<string, unknown> = {}) => ({
			providers: {
				"key/azure-openai": {
					name: "Team Azure",
					kind: "api_key",
					enabled: true,
					billing: "Your own Azure account",
					apiKey: {
						vendor: "azure-openai",
						endpoint: "https://fictional-team.openai.azure.com",
						secretRef: "PROVIDER_AZURE_OPENAI_KEY",
					},
					efforts: [],
					models: {},
					...extra,
				},
			},
		});
		const requests: Array<{ url: string; apiKey: string | null }> = [];
		function stubAzure(response: () => Response) {
			requests.length = 0;
			vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
				requests.push({
					url: String(url),
					apiKey: new Headers(init.headers).get("api-key"),
				});
				return response();
			});
			onTestFinished(() => vi.unstubAllGlobals());
		}
		const dictate = async () =>
			handleKernelVoiceTranscription(
				await upload(new File(["audio"], "clip.webm", { type: "audio/webm" })),
				env,
			);

		it("transcribes on the organization's own key and records its tenant-paid usage", async () => {
			transcribe.mockImplementationOnce(actualTranscribe);
			policy.mockResolvedValue(ownAzure());
			stubAzure(() => Response.json({ text: "from own key", duration: 2 }));
			const response = await dictate();
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				text: "from own key",
				provider: "azure",
			});
			expect(requests).toEqual([
				{
					url: "https://fictional-team.openai.azure.com/openai/deployments/gpt-transcribe/audio/transcriptions?api-version=2025-01-01-preview",
					apiKey: "fictional-azure-key",
				},
			]);
			expect(env.AI.run).not.toHaveBeenCalled();
			expect(
				sqlite
					.prepare(
						`SELECT gateway_id AS gateway, source, provider_execution_id AS execution FROM tedi_call_costs`,
					)
					.all(),
			).toEqual([
				{
					gateway: "provider-voice",
					source: "key/azure-openai:voice",
					execution: null,
				},
			]);
		});

		it("refuses a capped key that no rate prices, or that is at its limit, and sends nothing", async () => {
			transcribe.mockImplementation(actualTranscribe);
			policy.mockResolvedValue(ownAzure({ monthlySpendLimitUsd: 1 }));
			stubAzure(() => Response.json({ text: "unreachable" }));
			const unpriced = await dictate();
			expect(unpriced.status).toBe(403);
			expect(await unpriced.json()).toMatchObject({
				code: "pricing_unavailable",
			});

			// Any deployment's governed rate prices the organization's own key.
			sqlite.exec(
				`INSERT INTO provider_model_rate_versions (
					id, provider, model_id, deployment_scope, effective_from,
					input_microusd_per_million, output_microusd_per_million,
					cache_read_microusd_per_million, cache_write_microusd_per_million,
					currency, evidence_uri, evidence_digest, verified_at, published_at,
					published_by, change_reason
				) VALUES ('rate-azure','azure-openai','gpt-transcribe','["elsewhere"]',
					'2026-01-01T00:00:00.000Z',75000000,0,0,0,'USD','https://example.test/voice',
					'digest','2026-01-01T00:00:00.000Z','2026-01-01T00:00:00.000Z','test','fixture')`,
			);
			policy.mockResolvedValue(ownAzure({ monthlySpendLimitUsd: 0 }));
			const capped = await dictate();
			expect(capped.status).toBe(403);
			expect(await capped.json()).toMatchObject({
				code: "provider_spend_limit_reached",
			});
			expect(requests).toEqual([]);
			expect(env.AI.run).not.toHaveBeenCalled();
		});

		it("moves a failed own-key call to Tedix only when allowed, and records the move", async () => {
			transcribe.mockImplementation(actualTranscribe);
			vi.spyOn(console, "warn").mockImplementation(() => undefined);
			vi.spyOn(console, "error").mockImplementation(() => undefined);
			stubAzure(() => new Response("quota", { status: 429 }));
			policy.mockResolvedValue(ownAzure());
			expect((await dictate()).status).toBe(502);
			expect(env.AI.run).not.toHaveBeenCalled();

			policy.mockResolvedValue({
				...ownAzure(),
				providerFallback: "tedix_included",
			});
			const response = await dictate();
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				text: "from tedix",
				provider: "workers-ai",
			});
			expect(env.AI.run).toHaveBeenCalledOnce();
			const moves = sqlite
				.prepare(
					`SELECT metadata FROM audit_delivery_outbox WHERE action = 'provider.transition'`,
				)
				.all() as Array<{ metadata: string }>;
			expect(moves.map((row) => JSON.parse(row.metadata))).toEqual([
				expect.objectContaining({
					fromProvider: "key/azure-openai",
					toProvider: "tedix/workers-ai",
					fromPayer: "tenant",
					toPayer: "tedix",
					reason: "provider_failed",
				}),
			]);
		});
	});
	it("returns a bounded provider failure", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		transcribe.mockRejectedValueOnce(
			new Error("spoken content sk_live_secret", {
				cause: new TypeError("provider DSR=secret"),
			}),
		);
		expect(
			(
				await handleKernelVoiceTranscription(
					await upload(new File(["audio"], "clip.webm")),
					env,
				)
			).status,
		).toBe(502);
		expect(log).toHaveBeenCalledWith({
			component: "kernel-voice",
			event: "voice.transcription_failed",
			organizationId: ORG,
			exception: { type: "Error", cause: { type: "TypeError" } },
		});
		expect(JSON.stringify(log.mock.calls)).not.toMatch(
			/spoken content|sk_live_secret|DSR=secret|stack/,
		);
	});
});
