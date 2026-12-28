import { signInIdentities } from "@tedix/db/test/sign-in-identity";
import { sql } from "drizzle-orm";
vi.mock("@tedix/db/queries/data-residency", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/data-residency")>()),
	getOrganizationResidencyPolicy: vi.fn().mockResolvedValue(null),
}));
import { osWorkspaces } from "@tedix/db/schema-pg/tables/workspaces";
import {
	organizationMembers,
	organizations,
} from "@tedix/db/schema-pg/tables/access";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { suspendBrowserAgentSeat } from "@tedix/db/queries/member-seats";
import { Hono } from "hono";
import { migratedCoreFixture } from "../../test/core-postgres";
import { registerKernelRoutes } from "../http/kernel-routes";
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
let core: Awaited<ReturnType<typeof migratedCoreFixture>>;
const URL = "https://api.tedix.dev/kernel/voice/transcribe";
const app = new Hono<{ Bindings: CloudflareEnv }>();
app.use("*", (context, next) => withCoreStore(context.env, next));
registerKernelRoutes(app);

const { transcribeAudioAttachment: actualTranscribe } =
	await vi.importActual<typeof import("@tedix/voice/stt")>("@tedix/voice/stt");
beforeEach(async () => {
	vi.resetAllMocks();
	transcribe.mockResolvedValue({ text: "dictated text" });
	policy.mockResolvedValue({});
	// No governed voice rate is published in this database.
	core = await migratedCoreFixture();
	env = {
		CORE_STORE: "postgres",
		CORE_DATABASE_URL: core.url,
		PLATFORM_SERVICE_TOKEN: KEY,
		SECRETS_MASTER_KEY: "fictional-master-key",
		TEDIX_BILLING_SETTLEMENT_MODE: "external",
		AI_GATEWAY_ACCOUNT_ID: "acct",
		AI: {
			run: vi.fn(async () => ({ text: "from tedix", words: [{ end: 1 }] })),
		},
	} as unknown as CloudflareEnv;
	const { db } = core;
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
			email: "owner@example.test",
			kind: "human",
			role: "owner",
			status: "active",
		},
	]);
	await db.run(
		sql.raw(
			signInIdentities({ "seat-user": "user", "owner-user": "owner-provider" }),
		),
	);
});
afterEach(() => {
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function voiceHeaders() {
	const { token } = await mintKernelWsToken({
		organizationId: ORG,
		descopeUserId: "user",
		platformServiceToken: KEY,
	});
	return new Headers({ Authorization: `Bearer ${token}` });
}

async function upload() {
	const form = new FormData();
	form.set("file", new File(["audio"], "clip.webm", { type: "audio/webm" }));
	return new Request(URL, {
		method: "POST",
		headers: await voiceHeaders(),
		body: form,
	});
}

async function dictate() {
	return app.fetch(await upload(), env);
}

describe("voice transcription", () => {
	it.each([
		{
			reason: "a missing token",
			status: 401,
			revoke: (request: Request) => request.headers.delete("Authorization"),
		},
		{
			reason: "a token minted before seat suspension",
			status: 403,
			revoke: () =>
				suspendBrowserAgentSeat(core.db, {
					organizationId: ORG,
					memberId: "seat",
					actorUserId: "owner-user",
				}),
		},
		{
			reason: "unavailable membership authority",
			status: 503,
			revoke: () =>
				core.engine.exec(
					"ALTER TABLE organization_members RENAME TO unavailable_members",
				),
		},
	])("denies $reason before reading audio", async ({ status, revoke }) => {
		const request = await upload();
		await revoke(request);
		expect((await app.fetch(request, env)).status).toBe(status);
		expect(request.bodyUsed).toBe(false);
		expect(transcribe).not.toHaveBeenCalled();
	});

	it("rejects an oversized declared length without reading the body", async () => {
		const request = await upload();
		request.headers.set("content-length", String(26 * 1024 * 1024));
		expect((await app.fetch(request, env)).status).toBe(413);
		expect(request.bodyUsed).toBe(false);
	});

	it("cancels an oversized upload even if its declared length is small", async () => {
		const headers = await voiceHeaders();
		headers.set("content-length", "1");
		const chunk = new Uint8Array(1024 * 1024);
		const cancel = vi.fn();
		let remaining = 30;
		const init: RequestInit & { duplex: "half" } = {
			method: "POST",
			headers,
			duplex: "half",
			body: new ReadableStream<Uint8Array>({
				pull(controller) {
					controller.enqueue(chunk);
					if (--remaining === 0) controller.close();
				},
				cancel,
			}),
		};
		expect((await app.fetch(new Request(URL, init), env)).status).toBe(413);
		expect(cancel).toHaveBeenCalledOnce();
	});

	it("uses canonical authenticated organization for gateway metadata", async () => {
		const request = await upload();
		request.headers.set("X-Kernel-Organization-Id", "spoofed");
		const response = await app.fetch(request, env);
		expect(response.status).toBe(200);
		expect(transcribe).toHaveBeenCalledWith(
			expect.anything(),
			expect.anything(),
			expect.objectContaining({
				gatewayMetadata: expect.objectContaining({ orgId: ORG }),
			}),
		);
	});
	it("refuses managed dictation before provider dispatch when no rate is published", async () => {
		env.TEDIX_BILLING_SETTLEMENT_MODE = "managed";
		transcribe.mockImplementationOnce(actualTranscribe);
		const response = await dictate();
		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({
			code: "pricing_unavailable",
		});
		expect(env.AI.run).not.toHaveBeenCalled();
	});
	describe("on the organization's Providers", () => {
		const ownAzure = {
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
				},
			},
		};
		beforeEach(() => {
			transcribe.mockImplementation(actualTranscribe);
			policy.mockResolvedValue(ownAzure);
		});

		it("sends audio to the organization's provider using its key", async () => {
			const azure = vi.fn(async (_url: string, _init: RequestInit) =>
				Response.json({ text: "from own key", duration: 2 }),
			);
			vi.stubGlobal("fetch", azure);
			const response = await dictate();
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				text: "from own key",
				provider: "azure",
			});
			expect(azure).toHaveBeenCalledExactlyOnceWith(
				expect.stringMatching(
					/^https:\/\/fictional-team\.openai\.azure\.com\//,
				),
				expect.anything(),
			);
			expect(new Headers(azure.mock.calls[0][1].headers).get("api-key")).toBe(
				"fictional-azure-key",
			);
			expect(env.AI.run).not.toHaveBeenCalled();
		});

		it("names what the person can open, and transcribes when the names are refused", async () => {
			vi.spyOn(console, "warn").mockImplementation(() => undefined);
			const space = (id: string, name: string, owner: string | null) => ({
				id,
				organizationId: ORG,
				name,
				visibility: owner ? ("private" as const) : ("org" as const),
				ownerUserId: owner,
				createdByKind: "user" as const,
				createdById: "owner-provider",
				createdAt: "2026-12-01T00:00:00.000Z",
				updatedAt: "2026-12-01T00:00:00.000Z",
			});
			await core.db
				.insert(osWorkspaces)
				.values([
					space("w1", "Zephyrine launch", null),
					space("w2", "My quillwork", "user"),
					space("w3", "Hidden takeover", "owner-provider"),
				]);
			const sent: string[][] = [];
			vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
				const names = (init.body as FormData).getAll("keywords[]").map(String);
				sent.push(names);
				return names.length
					? new Response("Unknown parameter", { status: 400 })
					: Response.json({ text: "without names", duration: 2 });
			});
			const response = await dictate();
			expect(await response.json()).toMatchObject({ text: "without names" });
			expect(sent.map((names) => names.toSorted())).toEqual([
				["My quillwork", "Zephyrine launch"],
				[],
			]);
		});

		it("sends audio to Tedix after an own-key failure only with opt-in", async () => {
			vi.spyOn(console, "warn").mockImplementation(() => undefined);
			vi.spyOn(console, "error").mockImplementation(() => undefined);
			vi.stubGlobal(
				"fetch",
				async () => new Response("quota", { status: 429 }),
			);
			expect((await dictate()).status).toBe(502);
			expect(env.AI.run).not.toHaveBeenCalled();

			policy.mockResolvedValue({
				...ownAzure,
				providerFallback: "tedix_included",
			});
			const response = await dictate();
			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({
				text: "from tedix",
				provider: "workers-ai",
			});
			expect(env.AI.run).toHaveBeenCalledOnce();
		});
	});
	it("keeps provider error details out of the response and logs", async () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
		transcribe.mockRejectedValueOnce(
			new Error("spoken content sk_live_secret", {
				cause: new TypeError("provider DSR=secret"),
			}),
		);
		const response = await dictate();
		expect(response.status).toBe(502);
		expect(await response.json()).toEqual({ error: "Transcription failed" });
		expect(log).toHaveBeenCalled();
		expect(JSON.stringify(log.mock.calls)).not.toMatch(
			/spoken content|sk_live_secret|DSR=secret|stack/,
		);
	});
});
