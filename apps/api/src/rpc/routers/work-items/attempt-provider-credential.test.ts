import {
	hasRelayedAttemptCalls,
	readProviderKeyLedger,
} from "@tedix/db/queries/billing/provider-key-spend";
import { publishResidencyProvider } from "@tedix/db/queries/data-residency";
import { withCoreStore } from "@tedix/db/core-store/scope";
import { createMigratedPostgres } from "@tedix/db/test/test-postgres";
import { recordOwnKeyAttemptUsage } from "../../../services/own-key-attempt-usage";
import type { BaseContext } from "../../orpc";
import {
	afterEach,
	describe,
	expect,
	it,
	onTestFinished,
	vi,
} from "vite-plus/test";
import { issueAttemptProviderCredentialProcedure } from "./attempt-provider-credential";
import { handleAttemptGatewayRequest } from "../../../services/attempt-gateway-relay";

const mocks = vi.hoisted(() => ({
	providers: vi.fn(),
	policy: vi.fn(),
	secret: vi.fn(),
	session: vi.fn(),
	mintFailure: undefined as Error | undefined,
}));
vi.mock("@tedix/db/queries/control-plane/system-policy", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getActiveSystemPolicyDefinition: mocks.policy,
}));
vi.mock("@tedix/db/queries/runner-policy", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getOrganizationProviders: mocks.providers,
}));
vi.mock("@tedix/db/queries/organization-secrets", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getOrgSecret: mocks.secret,
}));
vi.mock("@tedix/db/utils/secrets-encryption", async (original) => ({
	...(await original<Record<string, unknown>>()),
	decryptSecret: async () => secret,
}));
vi.mock("../../../services/attempt-gateway-key", async (original) => {
	const actual =
		await original<typeof import("../../../services/attempt-gateway-key")>();
	return {
		...actual,
		mintAttemptGatewayKey: (
			...args: Parameters<typeof actual.mintAttemptGatewayKey>
		) =>
			mocks.mintFailure
				? Promise.reject(mocks.mintFailure)
				: actual.mintAttemptGatewayKey(...args),
	};
});
vi.mock("../../../services/provider-key-session", () => ({
	awsSessionCredentials: mocks.session,
}));

const org = "11111111-1111-4111-8111-111111111111";
const work = "33333333-3333-4333-8333-333333333333";
const attempt = "44444444-4444-4444-8444-444444444444";
const secret = "FICTIONALKEYID0001:example-secret-access-key-value";
afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.resetAllMocks();
	vi.restoreAllMocks();
	mocks.mintFailure = undefined;
});

const key = {
	name: "Amazon Bedrock key",
	kind: "api_key",
	enabled: true,
	billing: "Your own AWS account",
	useForCodingWork: true,
	apiKey: {
		vendor: "aws-bedrock",
		region: "us-east-1",
		accountId: "123456789012",
		secretRef: "PROVIDER_AWS_BEDROCK_KEY",
	},
	efforts: [],
	models: { "us.amazon.nova-micro-v1:0": {} },
};
const bedrockRoute = {
	modelProvider: "key/aws-bedrock",
	model: "us.amazon.nova-micro-v1:0",
};
const gatewayRoute = {
	modelProvider: "gateway/acme",
	model: "openai/gpt-6-mini",
};
const gatewayAt = (baseUrl: string, extra: object = {}) => ({
	"gateway/acme": {
		name: "Acme gateway",
		kind: "gateway",
		enabled: true,
		billing: "Your own gateway",
		useForCodingWork: true,
		...extra,
		gateway: {
			type: "openai-compatible",
			baseUrl,
			keySecretRef: "ACME_GATEWAY_KEY",
		},
		efforts: [],
		models: { "openai/gpt-6-mini": {} },
	},
});
const lastHour = () => new Date(Date.now() - 3_600_000).toISOString();

function seedAttempt(routing: Record<string, string>) {
	const expiresAt = new Date(Date.now() + 300_000).toISOString();
	return `INSERT INTO organizations(id,name,slug) VALUES('${org}','Example','example');
		INSERT INTO tedis(id,organization_id,name,slug) VALUES('runner','${org}','Runner','runner'),('other','${org}','Other','other');
		INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision) VALUES('${work}','${org}','Coding task','accepted','2026-12-10T00:00:00.000Z','test');
		INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,metadata) VALUES('${attempt}','${work}','${org}','tedi','runner','running',1,'2026-12-10T00:00:00.000Z','2026-12-10T00:00:00.000Z','${expiresAt}','${JSON.stringify({ routing })}');`;
}

function contexts(db: BaseContext["db"], url: string) {
	mocks.providers.mockResolvedValue({ "key/aws-bedrock": key });
	mocks.secret.mockResolvedValue({ encryptedValue: "sealed" });
	mocks.session.mockResolvedValue({
		accessKeyId: "ASIAEXAMPLE",
		secretAccessKey: "temporary-secret",
		sessionToken: "temporary-token",
		expiresAt: "2026-12-10T04:00:00.000Z",
	});
	return (tediId: string) =>
		({
			db,
			organizationId: org,
			headers: new Headers(),
			authType: "tedi",
			tediId,
			env: {
				SECRETS_MASTER_KEY: "master",
				PLATFORM_SERVICE_TOKEN: "platform-token",
				API_URL: "https://api.example.com",
				CORE_DATABASE_URL: url,
			},
		}) as unknown as BaseContext;
}

async function fixture(routing: Record<string, string>) {
	const { db, engine, url, close } = await createMigratedPostgres();
	onTestFinished(close);
	await engine.exec(
		"DROP TRIGGER work_attempt_admission_insert_guard ON work_attempts",
	);
	await engine.exec(seedAttempt(routing));
	const euOnly = () =>
		engine.exec(
			`INSERT INTO organization_residency_policies(organization_id,mode,revision,updated_at,updated_by) VALUES('${org}','eu',1,'2026-12-10T00:00:00.000Z','owner')`,
		);
	return Object.assign(contexts(db, url), { engine, euOnly });
}

const call = (
	context: BaseContext,
	provider = "key/aws-bedrock",
	transport?: "relay",
) =>
	Promise.resolve().then(() =>
		issueAttemptProviderCredentialProcedure["~orpc"].handler!({
			context,
			input: {
				id: work,
				attemptId: attempt,
				provider,
				...(transport ? { transport } : {}),
			},
			path: [],
			procedure: issueAttemptProviderCredentialProcedure,
			signal: undefined,
			lastEventId: undefined,
		} as never),
	);

async function relayCredential(...args: Parameters<typeof call>) {
	const credential = await call(...args);
	if (credential.vendor === "aws-bedrock")
		throw new Error("Expected relay credential");
	return credential;
}

const sse = (events: readonly unknown[]) =>
	events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join("");

function stubUpstream(answer: () => Response) {
	const upstream = vi.fn(async (_url: string, _init: RequestInit) => answer());
	vi.stubGlobal("fetch", upstream);
	return Object.assign(upstream, {
		firstUrl: () => upstream.mock.calls[0]![0],
		firstHeaders: () => new Headers(upstream.mock.calls[0]![1].headers),
	});
}

const stubStream = (stream: string) =>
	stubUpstream(
		() =>
			new Response(stream, {
				headers: { "content-type": "text/event-stream" },
			}),
	);

function relayer(
	context: BaseContext,
	credential: { baseUrl: string },
	path: string,
	headers: Record<string, string>,
) {
	const pending: Promise<unknown>[] = [];
	const send = (body: object, now = Date.now()) =>
		handleAttemptGatewayRequest(
			new Request(`${credential.baseUrl}${path}`, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
			}),
			context.env,
			(work) => pending.push(work),
			now,
			context.db,
		);
	return Object.assign(send, { settled: () => Promise.all(pending) });
}

const settle = (
	context: BaseContext,
	modelProvider: string,
	model = bedrockRoute.model,
	attemptId = attempt,
) =>
	recordOwnKeyAttemptUsage(context, {
		orgId: org,
		workItemId: work,
		attemptId,
		metadata: { routing: { modelProvider, model } },
		runnerMetrics: {
			usage: { input: 100, output: 20 },
			costBasis: "metered_rate",
			estimatedCostUsd: 0.25,
		},
		settledAt: new Date().toISOString(),
	});

describe("own-key credentials for an Attempt", () => {
	it("gives the Attempt's holder temporary credentials for the key its route names", async () => {
		const as = await fixture(bedrockRoute);
		await expect(call(as("runner"))).resolves.toMatchObject({
			provider: "key/aws-bedrock",
			region: "us-east-1",
			accountId: "123456789012",
			accessKeyId: "ASIAEXAMPLE",
			sessionToken: "temporary-token",
		});
		expect(mocks.session).toHaveBeenCalledWith(
			{
				accessKeyId: "FICTIONALKEYID0001",
				secretAccessKey: "example-secret-access-key-value",
			},
			"us-east-1",
		);
	});

	it("reports a server without the master key as unavailable, not as the organization's key", async () => {
		const as = await fixture(bedrockRoute);
		const keyless = Object.assign(as("runner"), { env: {} });
		await expect(call(keyless)).rejects.toMatchObject({
			code: "SERVICE_UNAVAILABLE",
		});
		expect(mocks.secret).not.toHaveBeenCalled();
		mocks.secret.mockResolvedValue(null);
		await expect(call(as("runner"))).rejects.toMatchObject({
			code: "CONFLICT",
			message: expect.stringContaining("missing or unreadable"),
		});
	});

	it("refuses another executor, an Attempt routed elsewhere and a key not turned on for coding before reading the key", async () => {
		const as = await fixture({ modelProvider: "amazon-bedrock", model: "x" });
		await expect(call(as("other"))).rejects.toThrow();
		await expect(call(as("runner"))).rejects.toThrow(
			"This Attempt was not routed to key/aws-bedrock",
		);
		const routed = await fixture(bedrockRoute);
		const { useForCodingWork: _on, ...off } = key;
		mocks.providers.mockResolvedValue({ "key/aws-bedrock": off });
		await expect(call(routed("runner"))).rejects.toThrow(
			'turn on "Use for coding Work"',
		);
		expect(mocks.secret).not.toHaveBeenCalled();
		expect(mocks.session).not.toHaveBeenCalled();
	});

	const chatStream = [
		{
			choices: [],
			usage: {
				prompt_tokens: 100,
				completion_tokens: 20,
				prompt_tokens_details: { cached_tokens: 40 },
			},
		},
	];
	const nativeKey = (vendor: string, model: string, apiKey: object = {}) => ({
		name: vendor,
		kind: "api_key",
		enabled: true,
		useForCodingWork: true,
		billing: "Your own key",
		apiKey: { vendor, secretRef: "NATIVE_PROVIDER_KEY", ...apiKey },
		efforts: [],
		models: { [model]: {} },
	});
	const bearer = ["authorization", "Bearer {key}"] as const;
	it.each([
		{
			vendor: "anthropic",
			model: "claude-sonnet-4-6",
			path: "/messages",
			upstream: "https://api.anthropic.com/v1/messages",
			upstreamHeader: ["x-api-key", "{key}"],
			spend: { provider: "anthropic", providerResource: null },
			events: [
				{
					type: "message_start",
					message: {
						usage: {
							input_tokens: 60,
							cache_read_input_tokens: 40,
							output_tokens: 1,
						},
					},
				},
				{ type: "message_delta", usage: { output_tokens: 20 } },
			],
		},
		{
			vendor: "openai",
			model: "gpt-5.4",
			path: "/responses",
			upstream: "https://api.openai.com/v1/responses",
			upstreamHeader: bearer,
			spend: { provider: "openai", providerResource: null },
			events: [
				{
					type: "response.completed",
					response: {
						usage: {
							input_tokens: 100,
							output_tokens: 20,
							input_tokens_details: { cached_tokens: 40 },
						},
					},
				},
			],
		},
		{
			vendor: "google",
			model: "gemini-3.8-flash",
			path: "/chat/completions",
			upstream:
				"https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
			upstreamHeader: bearer,
			// Chat counts Gemini API calls under AI Gateway's provider name.
			spend: { provider: "google-ai-studio", providerResource: null },
			events: chatStream,
		},
		{
			vendor: "azure-openai",
			model: "gpt-5.4",
			path: "/chat/completions",
			upstream:
				"https://example-resource.openai.azure.com/openai/v1/chat/completions",
			upstreamHeader: ["api-key", "{key}"],
			spend: { provider: "azure-openai", providerResource: "example-resource" },
			events: chatStream,
			apiKey: {
				endpoint: "https://example-resource.openai.azure.com",
				deployment: "gpt-5.4",
			},
		},
		{
			vendor: "gateway",
			provider: "gateway/acme",
			model: "openai/gpt-6-mini",
			ledgerModel: "gateway/acme/openai/gpt-6-mini",
			path: "/chat/completions",
			upstream: "https://llm.example.com/v1/chat/completions",
			upstreamHeader: bearer,
			spend: {
				provider: "tenant",
				providerResource: null,
				gatewayProviderId: "gateway/acme",
			},
			events: chatStream,
			entry: gatewayAt("https://llm.example.com/v1")["gateway/acme"],
		},
	] as const)(
		"relays $vendor with the organization's key on the admitted model, meters its stream and stops at the lease, limit or switch-off",
		async ({ vendor, model, path, events, upstream: target, ...e }) => {
			const provider = "provider" in e ? e.provider : `key/${vendor}`;
			const as = await fixture({ modelProvider: provider, model });
			const context = as("runner");
			const entry: object =
				"entry" in e
					? e.entry
					: nativeKey(vendor, model, "apiKey" in e ? e.apiKey : {});
			mocks.providers.mockResolvedValue({ [provider]: entry });
			const credential = await relayCredential(context, provider);
			expect(credential.vendor).toBe(vendor);
			expect(credential.apiKey).not.toContain(secret);
			expect(mocks.secret).not.toHaveBeenCalled();
			const stream = sse(events);
			const upstream = stubStream(stream);
			const relay = relayer(
				context,
				credential,
				path,
				path === "/messages"
					? { "x-api-key": credential.apiKey }
					: { authorization: `Bearer ${credential.apiKey}` },
			);
			const send = (requested = model, now?: number) =>
				relay({ model: requested, stream: true }, now);
			expect(await (await send()).text()).toBe(stream);
			await relay.settled();
			expect(upstream.firstUrl()).toBe(target);
			const [upstreamHeader, upstreamValue] = e.upstreamHeader;
			expect(upstream.firstHeaders().get(upstreamHeader)).toBe(
				upstreamValue.replace("{key}", secret),
			);
			const keyInstance = { id: provider, historical: true };
			const ledger = "ledgerModel" in e ? e.ledgerModel : model;
			await expect(
				readProviderKeyLedger(context.db, {
					organizationId: org,
					...e.spend,
					...("gatewayProviderId" in e.spend
						? {}
						: { keyInstance: { ...keyInstance, includeBedrockMeter: false } }),
					since: lastHour(),
				}),
			).resolves.toMatchObject({
				usage: [{ model: ledger, calls: 1, tokens: 120 }],
			});
			expect(
				(await as.engine.query("SELECT work_item_id FROM tedi_call_costs"))
					.rows,
			).toEqual([{ work_item_id: work }]);
			expect((await send("another-model")).status).toBe(400);
			// The key outlives the Attempt's lease; the relay still refuses it.
			expect((await send(model, Date.now() + 600_000)).status).toBe(403);
			await as.engine.exec("UPDATE tedi_call_costs SET estimated_cost_usd = 1");
			mocks.providers.mockResolvedValue({
				[provider]: { ...entry, monthlySpendLimitUsd: 0.5 },
			});
			expect((await send()).status).toBe(429);
			mocks.providers.mockResolvedValue({
				[provider]: { ...entry, useForCodingWork: false },
			});
			expect((await send()).status).toBe(403);
			expect(upstream).toHaveBeenCalledTimes(1);
		},
	);

	it("times out missing upstream headers and lets a longer stream finish", async () => {
		const as = await fixture(gatewayRoute);
		mocks.providers.mockResolvedValue(gatewayAt("https://llm.example.com/v1"));
		const context = as("runner");
		const credential = await relayCredential(
			context,
			gatewayRoute.modelProvider,
		);
		const relay = relayer(context, credential, "/chat/completions", {
			authorization: `Bearer ${credential.apiKey}`,
		});
		const body = { model: gatewayRoute.model, stream: true };
		const started = Promise.withResolvers<AbortSignal>();
		const upstream = vi.fn();
		upstream.mockImplementationOnce(
			(_url: string, { signal }: { signal: AbortSignal }) => {
				started.resolve(signal);
				return new Promise<Response>((_resolve, reject) => {
					signal.addEventListener("abort", () => reject(signal.reason), {
						once: true,
					});
				});
			},
		);
		vi.stubGlobal("fetch", upstream);
		vi.useFakeTimers();

		const pending = relay(body);
		const stalledSignal = await started.promise;
		await vi.advanceTimersByTimeAsync(59_999);
		expect(stalledSignal.aborted).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(stalledSignal.aborted).toBe(true);
		const timedOut = await pending;
		expect(timedOut.status).toBe(504);
		expect(await timedOut.text()).toContain(
			"Acme gateway did not answer in time",
		);

		const first = sse([{ choices: [] }]);
		const last = "data: [DONE]\n\n";
		upstream.mockImplementationOnce(
			async (_url: string, { signal }: { signal: AbortSignal }) =>
				new Response(
					new ReadableStream({
						start(controller) {
							const encoder = new TextEncoder();
							controller.enqueue(encoder.encode(first));
							const finish = setTimeout(() => {
								controller.enqueue(encoder.encode(last));
								controller.close();
							}, 60_001);
							signal.addEventListener(
								"abort",
								() => {
									clearTimeout(finish);
									controller.error(signal.reason);
								},
								{ once: true },
							);
						},
					}),
					{ headers: { "content-type": "text/event-stream" } },
				),
		);
		const streaming = await relay(body);
		expect(streaming.status).toBe(200);
		await vi.advanceTimersByTimeAsync(60_001);
		expect(await streaming.text()).toBe(first + last);
	});

	it("records a reply that ends after the request closed its database client", async () => {
		const as = await fixture(gatewayRoute);
		mocks.providers.mockResolvedValue(gatewayAt("https://llm.example.com/v1"));
		const { env } = as("runner");
		const credential = await relayCredential(
			as("runner"),
			gatewayRoute.modelProvider,
		);
		const reply = new TransformStream<Uint8Array, Uint8Array>();
		vi.stubGlobal(
			"fetch",
			async () =>
				new Response(reply.readable, {
					headers: { "content-type": "text/event-stream" },
				}),
		);
		const closing: Promise<unknown>[] = [];
		const recording: Promise<unknown>[] = [];
		const response = await withCoreStore(
			env,
			() =>
				handleAttemptGatewayRequest(
					new Request(`${credential.baseUrl}/chat/completions`, {
						method: "POST",
						headers: { authorization: `Bearer ${credential.apiKey}` },
						body: JSON.stringify({ model: gatewayRoute.model, stream: true }),
					}),
					env,
					(work) => recording.push(work),
				),
			(promise) => closing.push(promise),
			0,
		);
		await Promise.all(closing);
		const read = response.text();
		const writer = reply.writable.getWriter();
		await writer.write(new TextEncoder().encode(sse(chatStream)));
		await writer.close();
		await read;
		await Promise.all(recording);
		expect(
			(await as.engine.query("SELECT total_tokens FROM tedi_call_costs")).rows,
		).toEqual([{ total_tokens: 120 }]);
	});

	it("runs a pinned runner's Attempt for an EU-only organization only on a verified EU route", async () => {
		const as = await fixture(gatewayRoute);
		mocks.providers.mockResolvedValue(gatewayAt("https://llm.example.com/v1"));
		const context = as("runner");
		await as.euOnly();
		// Only a different endpoint is verified EU: no credential, no key read.
		await publishResidencyProvider(
			context.db,
			{
				memberKey: "acme-eu",
				revision: 1,
				execution: {
					provider: "tenant",
					requestModel: "gateway/acme/openai/gpt-6-mini",
					gatewayAccountId: null,
					gatewayId: null,
					transportKind: "direct-https",
					apiKind: "tenant-chat",
					providerResource: null,
					providerOrigin: "https://llm.eu.example.com",
					deployment: "openai/gpt-6-mini",
				},
				modalities: ["text"],
				jurisdiction: "eu",
				credentialRef: "ACME_GATEWAY_KEY",
				evidenceRef: "https://evidence.example/acme-eu",
				expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
				enabled: true,
			},
			"operator",
			"2026-12-10T00:00:00.000Z",
		);
		await expect(call(context, "gateway/acme")).rejects.toThrow(
			"https://llm.example.com is not a verified EU endpoint",
		);
		expect(mocks.secret).not.toHaveBeenCalled();
		// Moving the gateway to the verified EU endpoint admits the Attempt.
		mocks.providers.mockResolvedValue(
			gatewayAt("https://llm.eu.example.com/v1"),
		);
		const credential = await relayCredential(context, "gateway/acme");
		const upstream = stubUpstream(() =>
			Response.json({
				choices: [],
				usage: { prompt_tokens: 1, completion_tokens: 1 },
			}),
		);
		const relay = relayer(context, credential, "/chat/completions", {
			authorization: `Bearer ${credential.apiKey}`,
		});
		const ask = (content: unknown) =>
			relay({
				model: "openai/gpt-6-mini",
				messages: [{ role: "user", content }],
			});
		expect((await ask("hello")).status).toBe(200);
		// The EU entry covers text only: an image is refused, never sent elsewhere.
		const image = await ask([
			{ type: "image_url", image_url: { url: "data:image/png;base64,AA" } },
		]);
		expect(image.status).toBe(403);
		expect(upstream).toHaveBeenCalledTimes(1);
		expect(upstream.firstUrl()).toBe(
			"https://llm.eu.example.com/v1/chat/completions",
		);
		// The gateway moving out of the EU stops a key minted while it was in.
		mocks.providers.mockResolvedValue(gatewayAt("https://llm.example.com/v1"));
		expect((await ask("hello")).status).toBe(403);
		expect(upstream).toHaveBeenCalledTimes(1);
		await relay.settled();
		// Direct Bedrock credentials in a US region are never issued.
		const bedrock = await fixture(bedrockRoute);
		await bedrock.euOnly();
		await expect(call(bedrock("runner"))).rejects.toThrow(
			"EU model processing",
		);
		expect(mocks.session).not.toHaveBeenCalled();
	});

	it("distinguishes upstream key refusals from Attempt authentication failures", async () => {
		const as = await fixture(gatewayRoute);
		mocks.providers.mockResolvedValue(gatewayAt("https://llm.example.com/v1"));
		const context = as("runner");
		const credential = await relayCredential(context, "gateway/acme");
		const relay = relayer(context, credential, "/chat/completions", {
			authorization: `Bearer ${credential.apiKey}`,
		});
		const body = {
			model: gatewayRoute.model,
			messages: [{ role: "user", content: "hello" }],
		};

		for (const status of [401, 403]) {
			stubUpstream(() => new Response(null, { status }));
			const response = await relay(body);
			expect(response.status).toBe(502);
			expect(await response.json()).toMatchObject({
				error: {
					message: expect.stringContaining(
						"Acme gateway rejected its provider key",
					),
				},
			});
		}

		for (const status of [429, 503]) {
			stubUpstream(() => new Response(null, { status }));
			expect((await relay(body)).status).toBe(status);
		}
	});

	it("returns a fixed message when the relay key cannot be minted and logs no error text", async () => {
		const as = await fixture(gatewayRoute);
		mocks.providers.mockResolvedValue(gatewayAt("https://llm.example.com/v1"));
		const leaked = "signing failed with platform-token near secret-material";
		mocks.mintFailure = new Error(leaked);
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		const failure = await call(as("runner"), "gateway/acme").catch(
			(error: unknown) => error,
		);
		expect(failure).toMatchObject({
			code: "SERVICE_UNAVAILABLE",
			message:
				"Tedix could not issue a relay key for this Attempt; retry shortly",
		});
		expect(logged).toHaveBeenCalledWith(
			expect.objectContaining({ event: "attempt_relay_key_mint_failed" }),
		);
		expect(JSON.stringify(logged.mock.calls)).not.toContain("secret-material");
	});

	it("holds one Bedrock key's chat, relayed and direct coding calls to its monthly limit", async () => {
		const claude = "anthropic.claude-sonnet-4-6";
		const nova = "us.amazon.nova-micro-v1:0";
		const routing = { modelProvider: "key/aws-bedrock", model: claude };
		const as = await fixture(routing);
		const context = as("runner");
		const { engine } = as;
		const limited = {
			...key,
			monthlySpendLimitUsd: 1,
			models: { [claude]: {}, [nova]: {} },
		};
		mocks.providers.mockResolvedValue({ "key/aws-bedrock": limited });
		// Direct AWS credentials would run unseen past the limit; the relay is required.
		await expect(call(context)).rejects.toThrow("Update the Tedix CLI");
		expect(mocks.session).not.toHaveBeenCalled();
		const credential = await relayCredential(context, undefined, "relay");
		expect(credential).toMatchObject({
			provider: "key/aws-bedrock",
			vendor: "anthropic",
			model: claude,
		});
		const stream = sse([
			{
				type: "message_start",
				message: { usage: { input_tokens: 100, output_tokens: 1 } },
			},
			{ type: "message_delta", usage: { output_tokens: 20 } },
		]);
		const upstream = stubStream(stream);
		const relay = relayer(context, credential, "/messages", {
			"x-api-key": credential.apiKey,
		});
		const send = () => relay({ model: claude, stream: true });
		expect(await (await send()).text()).toBe(stream);
		await relay.settled();
		expect(upstream.firstUrl()).toBe(
			"https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages",
		);
		const sent = upstream.firstHeaders();
		expect(sent.get("authorization")).toMatch(
			/^AWS4-HMAC-SHA256 Credential=FICTIONALKEYID0001\/\d{8}\/us-east-1\/bedrock-mantle\//,
		);
		expect(sent.get("x-api-key")).toBeNull();
		// The relay wrote a row per call; settlement adds none for this Attempt.
		const east = bedrockRoute.modelProvider;
		await expect(settle(context, east, claude)).resolves.toEqual({
			recorded: false,
		});
		await expect(
			hasRelayedAttemptCalls(context.db, {
				organizationId: "another-org",
				workItemId: work,
				attemptId: attempt,
			}),
		).resolves.toBe(false);
		await engine.exec("UPDATE tedi_call_costs SET estimated_cost_usd = 0.25");
		// A direct runner on the same key reports its usage at settlement.
		const direct = "55555555-5555-4555-8555-555555555555";
		await expect(settle(context, east, nova, direct)).resolves.toEqual({
			recorded: true,
		});
		// Chat on the same key, recorded from its AI Gateway log.
		await engine.exec(`INSERT INTO provider_execution_attempts(id,organization_id,source,idempotency_key,settlement_mode,provider,request_model,gateway_account_id,gateway_id,transport_kind,api_kind,provider_resource,provider_origin,deployment,deployment_scope,authorized_at,send_before,provider_key_id)
			VALUES('chat-execution','${org}','chat','chat-call','external','aws-bedrock','${claude}','gateway-account','gateway','gateway-https','bedrock-messages','123456789012','https://bedrock-mantle.us-east-1.api.aws','${claude}','regional','2026-12-01T00:00:00.000Z','2026-12-01T00:05:00.000Z','key/aws-bedrock');
			INSERT INTO tedi_call_costs(id,org_id,gateway_id,gateway_log_id,provider,provider_resource,snapshot_at,model,estimated_cost_usd,provider_execution_id)
			VALUES('chat-row','${org}','gateway','chat-row','aws-bedrock','123456789012','${new Date().toISOString()}','${claude}',0.25,'chat-execution')`);
		// Relay, direct and chat total 0.75: one more call is still allowed.
		expect(await (await send()).text()).toBe(stream);
		await relay.settled();
		await engine.exec("UPDATE tedi_call_costs SET estimated_cost_usd = 0.25");
		// The fourth call reached the limit: the next call and credential are refused.
		expect((await send()).status).toBe(429);
		await expect(call(context, undefined, "relay")).rejects.toThrow(
			"reached its monthly spend limit",
		);
		expect(upstream).toHaveBeenCalledTimes(2);
	});

	it("gives direct AWS credentials for a model the relay cannot run only without a spend limit", async () => {
		const context = (await fixture(bedrockRoute))("runner");
		mocks.providers.mockResolvedValue({
			"key/aws-bedrock": { ...key, monthlySpendLimitUsd: 50 },
		});
		await expect(call(context)).rejects.toThrow("Choose an Anthropic model");
		expect(mocks.session).not.toHaveBeenCalled();
	});

	it("counts direct Bedrock usage from the meter in covered regions and from settlement elsewhere", async () => {
		const context = (await fixture(bedrockRoute))("runner");
		Object.assign(context.env, {
			AWS_BEDROCK_METER_ACCESS_KEY_ID: "meter-key",
			AWS_BEDROCK_METER_SECRET_ACCESS_KEY: "meter-secret",
		});
		const { accountId, region } = key.apiKey;
		mocks.policy.mockResolvedValue({
			bedrockUsageMeter: {
				version: 1,
				accounts: [{ accountId, organizationId: org, regions: [region] }],
			},
		});
		const east = bedrockRoute.modelProvider;
		const west = "key/aws-bedrock-west";
		const westKey = { ...key, apiKey: { ...key.apiKey, region: "us-west-2" } };
		mocks.providers.mockResolvedValue({ [east]: key, [west]: westKey });
		await expect(settle(context, east)).resolves.toEqual({ recorded: false });
		await expect(settle(context, west)).resolves.toEqual({ recorded: true });
	});
});
