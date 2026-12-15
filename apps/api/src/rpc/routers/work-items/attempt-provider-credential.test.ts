import { DatabaseSync } from "node:sqlite";
import { createDbClient } from "@tedix/db/client";
import { BEDROCK_METER_GATEWAY_ID } from "@tedix/db/queries/billing/bedrock-usage";
import {
	listProviderKeyUsage,
	providerKeySpendAttribution,
	sumProviderKeySpend,
} from "@tedix/db/queries/billing/provider-key-spend";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import { publishResidencyProvider } from "@tedix/db/queries/data-residency";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import { recordOwnKeyAttemptUsage } from "../../../services/own-key-attempt-usage";
import type { BaseContext } from "../../orpc";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { issueAttemptProviderCredentialProcedure } from "./attempt-provider-credential";
import { handleAttemptGatewayRequest } from "../../../services/attempt-gateway-relay";

const mocks = vi.hoisted(() => ({
	providers: vi.fn(),
	policy: vi.fn(),
	secret: vi.fn(),
	session: vi.fn(),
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
	decryptSecret: async () =>
		"FICTIONALKEYID0001:example-secret-access-key-value",
}));
vi.mock("../../../services/provider-key-session", () => ({
	awsSessionCredentials: mocks.session,
}));

const org = "11111111-1111-4111-8111-111111111111";
const work = "33333333-3333-4333-8333-333333333333";
const attempt = "44444444-4444-4444-8444-444444444444";
const databases: DatabaseSync[] = [];
afterEach(() => {
	for (const db of databases.splice(0)) db.close();
	vi.unstubAllGlobals();
	vi.resetAllMocks();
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

function fixture(routing: Record<string, string>) {
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	databases.push(sqlite);
	sqlite.exec("DROP TRIGGER work_attempt_admission_insert_guard");
	const expiresAt = new Date(Date.now() + 300_000).toISOString();
	sqlite.exec(`INSERT INTO organizations(id,name,slug) VALUES('${org}','Example','example');
		INSERT INTO tedis(id,organization_id,name,slug) VALUES('runner','${org}','Runner','runner'),('other','${org}','Other','other');
		INSERT INTO work_items(id,org_id,title,disposition,created_at,admission_spec_revision) VALUES('${work}','${org}','Coding task','accepted','2026-12-10T00:00:00.000Z','test');
		INSERT INTO work_attempts(id,work_item_id,org_id,executor_type,executor_id,runtime_state,attempt_number,started_at,heartbeat_at,expires_at,metadata) VALUES('${attempt}','${work}','${org}','tedi','runner','running',1,'2026-12-10T00:00:00.000Z','2026-12-10T00:00:00.000Z','${expiresAt}','${JSON.stringify({ routing })}');`);
	const db = createDbClient(createD1Facade(sqlite));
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
			env: { SECRETS_MASTER_KEY: "master" },
		}) as unknown as BaseContext;
}

const call = (context: BaseContext, provider = "key/aws-bedrock") =>
	Promise.resolve().then(() =>
		issueAttemptProviderCredentialProcedure["~orpc"].handler!({
			context,
			input: { id: work, attemptId: attempt, provider },
			path: [],
			procedure: issueAttemptProviderCredentialProcedure,
			signal: undefined,
			lastEventId: undefined,
		} as never),
	);

describe("own-key credentials for an Attempt", () => {
	it("gives the Attempt's holder temporary credentials for the key its route names", async () => {
		const as = fixture({
			modelProvider: "key/aws-bedrock",
			model: "us.amazon.nova-micro-v1:0",
		});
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
		const as = fixture({
			modelProvider: "key/aws-bedrock",
			model: "us.amazon.nova-micro-v1:0",
		});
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
		const as = fixture({ modelProvider: "amazon-bedrock", model: "x" });
		await expect(call(as("other"))).rejects.toThrow();
		await expect(call(as("runner"))).rejects.toThrow(
			"This Attempt was not routed to key/aws-bedrock",
		);
		const routed = fixture({
			modelProvider: "key/aws-bedrock",
			model: "us.amazon.nova-micro-v1:0",
		});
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
	it.each([
		{
			vendor: "anthropic",
			model: "claude-sonnet-4-6",
			path: "/messages",
			header: "x-api-key",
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
			header: "authorization",
			upstream: "https://api.openai.com/v1/responses",
			upstreamHeader: ["authorization", "Bearer {key}"],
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
			header: "authorization",
			upstream:
				"https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
			upstreamHeader: ["authorization", "Bearer {key}"],
			// Chat counts Gemini API calls under AI Gateway's provider name.
			spend: { provider: "google-ai-studio", providerResource: null },
			events: chatStream,
		},
		{
			vendor: "azure-openai",
			model: "gpt-5.4",
			path: "/chat/completions",
			header: "authorization",
			apiKey: {
				endpoint: "https://example-resource.openai.azure.com",
				deployment: "gpt-5.4",
			},
			upstream:
				"https://example-resource.openai.azure.com/openai/v1/chat/completions",
			upstreamHeader: ["api-key", "{key}"],
			spend: { provider: "azure-openai", providerResource: "example-resource" },
			events: chatStream,
		},
	] as const)(
		"relays $vendor on the admitted model and meters its stream",
		async ({ vendor, model, path, header, events, upstream: target, ...e }) => {
			const provider = `key/${vendor}`;
			const context = fixture({ modelProvider: provider, model })("runner");
			const entry = {
				name: vendor,
				kind: "api_key",
				enabled: true,
				useForCodingWork: true,
				billing: "Your own key",
				apiKey: {
					vendor,
					secretRef: "NATIVE_PROVIDER_KEY",
					...("apiKey" in e ? e.apiKey : {}),
				},
				efforts: [],
				models: { [model]: {} },
			};
			mocks.providers.mockResolvedValue({ [provider]: entry });
			const env = {
				SECRETS_MASTER_KEY: "master",
				PLATFORM_SERVICE_TOKEN: "platform-token",
				API_URL: "https://api.example.com",
			};
			Object.assign(context, { env });
			const credential = await call(context, provider);
			if (credential.vendor === "aws-bedrock")
				throw new Error("Expected relay credential");
			const secret = "FICTIONALKEYID0001:example-secret-access-key-value";
			expect(credential.vendor).toBe(vendor);
			expect(credential.apiKey).not.toContain(secret);
			expect(mocks.secret).not.toHaveBeenCalled();
			const stream = events
				.map((event) => `data: ${JSON.stringify(event)}\n\n`)
				.join("");
			const upstream = vi.fn(
				async (_url: string, _init: RequestInit) =>
					new Response(stream, {
						headers: { "content-type": "text/event-stream" },
					}),
			);
			vi.stubGlobal("fetch", upstream);
			const pending: Promise<unknown>[] = [];
			const relay = (requested = model, now = Date.now()) =>
				handleAttemptGatewayRequest(
					new Request(`${credential.baseUrl}${path}`, {
						method: "POST",
						headers: {
							[header]:
								vendor === "anthropic"
									? credential.apiKey
									: `Bearer ${credential.apiKey}`,
						},
						body: JSON.stringify({ model: requested, stream: true }),
					}),
					env,
					(work) => pending.push(work),
					now,
					context.db,
				);
			const answered = await relay();
			expect(await answered.text()).toBe(stream);
			await Promise.all(pending);
			expect(upstream.mock.calls[0]![0]).toBe(target);
			const [upstreamHeader, upstreamValue] = e.upstreamHeader;
			expect(
				new Headers(upstream.mock.calls[0]![1].headers).get(upstreamHeader),
			).toBe(upstreamValue.replace("{key}", secret));
			await expect(
				listProviderKeyUsage(context.db, {
					organizationId: org,
					...e.spend,
					keyInstance: {
						id: provider,
						historical: true,
						includeBedrockMeter: false,
					},
					since: new Date(Date.now() - 3_600_000).toISOString(),
				}),
			).resolves.toMatchObject([{ model, calls: 1, tokens: 120 }]);
			expect((await relay("another-model")).status).toBe(400);
			expect((await relay(model, Date.now() + 600_000)).status).toBe(403);
			databases
				.at(-1)!
				.exec("UPDATE tedi_call_costs SET estimated_cost_usd = 1");
			mocks.providers.mockResolvedValue({
				[provider]: { ...entry, monthlySpendLimitUsd: 0.5 },
			});
			expect((await relay()).status).toBe(429);
			mocks.providers.mockResolvedValue({
				[provider]: { ...entry, useForCodingWork: false },
			});
			expect((await relay()).status).toBe(403);
			expect(upstream).toHaveBeenCalledTimes(1);
		},
	);

	it("relays a gateway Attempt's calls with the organization's key only while the Attempt is live", async () => {
		const as = fixture({
			modelProvider: "gateway/acme",
			model: "openai/gpt-6-mini",
		});
		mocks.providers.mockResolvedValue({
			"gateway/acme": {
				name: "Acme gateway",
				kind: "gateway",
				enabled: true,
				billing: "Your own gateway",
				useForCodingWork: true,
				monthlySpendLimitUsd: 50,
				gateway: {
					type: "openai-compatible",
					baseUrl: "https://llm.example.com/v1",
					keySecretRef: "ACME_GATEWAY_KEY",
				},
				efforts: [],
				models: { "openai/gpt-6-mini": {} },
			},
		});
		const context = as("runner");
		const env = {
			SECRETS_MASTER_KEY: "master",
			PLATFORM_SERVICE_TOKEN: "platform-token",
			API_URL: "https://api.example.com",
		};
		Object.assign(context, { env });
		const credential = await call(context, "gateway/acme");
		if (credential.vendor === "aws-bedrock")
			throw new Error("Expected relay credential");
		expect(credential).toMatchObject({
			vendor: "gateway",
			model: "openai/gpt-6-mini",
			baseUrl: "https://api.example.com/work-attempts/gateway/v1",
		});
		const upstream = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json({
				choices: [{ message: { role: "assistant", content: "done" } }],
				usage: { prompt_tokens: 1200, completion_tokens: 300 },
			}),
		);
		vi.stubGlobal("fetch", upstream);
		const relay = (model = "openai/gpt-6-mini", now = Date.now()) =>
			handleAttemptGatewayRequest(
				new Request(`${credential.baseUrl}/chat/completions`, {
					method: "POST",
					headers: { authorization: `Bearer ${credential.apiKey}` },
					body: JSON.stringify({ model, messages: [] }),
				}),
				env,
				(work) => pending.push(work),
				now,
				context.db,
			);
		const pending: Promise<unknown>[] = [];
		const answered = await relay();
		expect(answered.status).toBe(200);
		await answered.text();
		await Promise.all(pending);
		expect(upstream.mock.calls[0]![0]).toBe(
			"https://llm.example.com/v1/chat/completions",
		);
		expect(
			new Headers(upstream.mock.calls[0]![1].headers).get("authorization"),
		).toBe("Bearer FICTIONALKEYID0001:example-secret-access-key-value");
		const sqlite = databases.at(-1)!;
		expect(
			sqlite
				.prepare(
					"SELECT org_id, work_item_id, model, provider, gateway_id, input_tokens, output_tokens, provider_execution_id FROM tedi_call_costs",
				)
				.all(),
		).toEqual([
			{
				org_id: org,
				work_item_id: work,
				model: "gateway/acme/openai/gpt-6-mini",
				provider: "tenant",
				gateway_id: "provider-key-attempt",
				input_tokens: 1200,
				output_tokens: 300,
				provider_execution_id: null,
			},
		]);
		await expect(
			sumProviderKeySpend(context.db, {
				organizationId: org,
				provider: "tenant",
				providerResource: null,
				gatewayProviderId: "gateway/acme",
				since: new Date(Date.now() - 3_600_000).toISOString(),
			}),
		).resolves.toMatchObject({ calls: 1 });
		await expect(
			listProviderKeyUsage(context.db, {
				organizationId: org,
				provider: "tenant",
				providerResource: null,
				gatewayProviderId: "gateway/acme",
				since: new Date(Date.now() - 3_600_000).toISOString(),
			}),
		).resolves.toMatchObject([
			{ model: "gateway/acme/openai/gpt-6-mini", calls: 1, tokens: 1500 },
		]);
		expect((await relay("openai/gpt-6")).status).toBe(400);
		// The key outlives the Attempt's lease; the relay still refuses it.
		expect((await relay(undefined, Date.now() + 600_000)).status).toBe(403);
		expect(upstream).toHaveBeenCalledTimes(1);
		vi.unstubAllGlobals();
	});

	it("runs a pinned runner's Attempt for an EU-only organization only on a verified EU route", async () => {
		const as = fixture({
			modelProvider: "gateway/acme",
			model: "openai/gpt-6-mini",
		});
		const gateway = (baseUrl: string) => ({
			"gateway/acme": {
				name: "Acme gateway",
				kind: "gateway",
				enabled: true,
				billing: "Your own gateway",
				useForCodingWork: true,
				gateway: {
					type: "openai-compatible",
					baseUrl,
					keySecretRef: "ACME_GATEWAY_KEY",
				},
				efforts: [],
				models: { "openai/gpt-6-mini": {} },
			},
		});
		mocks.providers.mockResolvedValue(gateway("https://llm.example.com/v1"));
		const context = as("runner");
		const env = {
			SECRETS_MASTER_KEY: "master",
			PLATFORM_SERVICE_TOKEN: "platform-token",
			API_URL: "https://api.example.com",
		};
		Object.assign(context, { env });
		databases
			.at(-1)!
			.exec(
				`INSERT INTO organization_residency_policies(organization_id,mode,revision,updated_at,updated_by) VALUES('${org}','eu',1,'2026-12-10T00:00:00.000Z','owner')`,
			);
		const publish = (
			memberKey: string,
			origin: string,
			modalities: ("text" | "image")[],
		) =>
			publishResidencyProvider(
				context.db,
				{
					memberKey,
					revision: 1,
					execution: {
						provider: "tenant",
						requestModel: "gateway/acme/openai/gpt-6-mini",
						gatewayAccountId: null,
						gatewayId: null,
						transportKind: "direct-https",
						apiKind: "tenant-chat",
						providerResource: null,
						providerOrigin: origin,
						deployment: "openai/gpt-6-mini",
					},
					modalities,
					jurisdiction: "eu",
					credentialRef: "ACME_GATEWAY_KEY",
					evidenceRef: "https://evidence.example/acme-eu",
					expiresAt: new Date(Date.now() + 86_400_000).toISOString(),
					enabled: true,
				},
				"operator",
				"2026-12-10T00:00:00.000Z",
			);
		// Only a different endpoint is verified EU: no credential, no key read.
		await publish("acme-eu", "https://llm.eu.example.com", ["text"]);
		await expect(call(context, "gateway/acme")).rejects.toThrow(
			"https://llm.example.com is not a verified EU endpoint",
		);
		expect(mocks.secret).not.toHaveBeenCalled();
		// Moving the gateway to the verified EU endpoint admits the Attempt.
		mocks.providers.mockResolvedValue(gateway("https://llm.eu.example.com/v1"));
		const credential = await call(context, "gateway/acme");
		if (credential.vendor === "aws-bedrock")
			throw new Error("Expected relay credential");
		const upstream = vi.fn(async (_url: string, _init: RequestInit) =>
			Response.json({
				choices: [],
				usage: { prompt_tokens: 1, completion_tokens: 1 },
			}),
		);
		vi.stubGlobal("fetch", upstream);
		const relay = (content: unknown) =>
			handleAttemptGatewayRequest(
				new Request(`${credential.baseUrl}/chat/completions`, {
					method: "POST",
					headers: { authorization: `Bearer ${credential.apiKey}` },
					body: JSON.stringify({
						model: "openai/gpt-6-mini",
						messages: [{ role: "user", content }],
					}),
				}),
				env,
				() => {},
				Date.now(),
				context.db,
			);
		expect((await relay("hello")).status).toBe(200);
		// The EU entry covers text only: an image is refused, never sent elsewhere.
		const image = await relay([
			{ type: "image_url", image_url: { url: "data:image/png;base64,AA" } },
		]);
		expect(image.status).toBe(403);
		expect(upstream).toHaveBeenCalledTimes(1);
		expect(upstream.mock.calls[0]![0]).toBe(
			"https://llm.eu.example.com/v1/chat/completions",
		);
		// The gateway moving out of the EU stops a key minted while it was in.
		mocks.providers.mockResolvedValue(gateway("https://llm.example.com/v1"));
		expect((await relay("hello")).status).toBe(403);
		expect(upstream).toHaveBeenCalledTimes(1);
		// Direct Bedrock credentials in a US region are never issued.
		const bedrock = fixture({
			modelProvider: "key/aws-bedrock",
			model: "us.amazon.nova-micro-v1:0",
		});
		databases
			.at(-1)!
			.exec(
				`INSERT INTO organization_residency_policies(organization_id,mode,revision,updated_at,updated_by) VALUES('${org}','eu',1,'2026-12-10T00:00:00.000Z','owner')`,
			);
		await expect(call(bedrock("runner"))).rejects.toThrow(
			"EU model processing",
		);
		expect(mocks.session).not.toHaveBeenCalled();
	});

	it("holds one Bedrock key's chat, relayed and direct coding calls to its monthly limit", async () => {
		const claude = "anthropic.claude-sonnet-4-6";
		const nova = "us.amazon.nova-micro-v1:0";
		const context = fixture({
			modelProvider: "key/aws-bedrock",
			model: claude,
		})("runner");
		const sqlite = databases.at(-1)!;
		const env = {
			SECRETS_MASTER_KEY: "master",
			PLATFORM_SERVICE_TOKEN: "platform-token",
			API_URL: "https://api.example.com",
		};
		Object.assign(context, { env });
		const limited = {
			...key,
			monthlySpendLimitUsd: 1,
			models: { [claude]: {}, [nova]: {} },
		};
		mocks.providers.mockResolvedValue({ "key/aws-bedrock": limited });
		const issue = (transport?: "relay") =>
			Promise.resolve().then(() =>
				issueAttemptProviderCredentialProcedure["~orpc"].handler!({
					context,
					input: {
						id: work,
						attemptId: attempt,
						provider: "key/aws-bedrock",
						...(transport ? { transport } : {}),
					},
					path: [],
					procedure: issueAttemptProviderCredentialProcedure,
					signal: undefined,
					lastEventId: undefined,
				} as never),
			);
		// Direct AWS credentials would run unseen past the limit; the relay is required.
		await expect(issue()).rejects.toThrow("Update the Tedix CLI");
		expect(mocks.session).not.toHaveBeenCalled();
		const credential = await issue("relay");
		expect(credential).toMatchObject({
			provider: "key/aws-bedrock",
			vendor: "anthropic",
			model: claude,
		});
		if (credential.vendor === "aws-bedrock")
			throw new Error("Expected relay credential");
		const stream = [
			{
				type: "message_start",
				message: { usage: { input_tokens: 100, output_tokens: 1 } },
			},
			{ type: "message_delta", usage: { output_tokens: 20 } },
		]
			.map((event) => `data: ${JSON.stringify(event)}\n\n`)
			.join("");
		const upstream = vi.fn(
			async (_url: string, _init: RequestInit) =>
				new Response(stream, {
					headers: { "content-type": "text/event-stream" },
				}),
		);
		vi.stubGlobal("fetch", upstream);
		const pending: Promise<unknown>[] = [];
		const relay = () =>
			handleAttemptGatewayRequest(
				new Request(`${credential.baseUrl}/messages`, {
					method: "POST",
					headers: { "x-api-key": credential.apiKey },
					body: JSON.stringify({ model: claude, stream: true }),
				}),
				env,
				(work) => pending.push(work),
				Date.now(),
				context.db,
			);
		const answered = await relay();
		expect(await answered.text()).toBe(stream);
		await Promise.all(pending);
		expect(upstream.mock.calls[0]![0]).toBe(
			"https://bedrock-mantle.us-east-1.api.aws/anthropic/v1/messages",
		);
		const sent = new Headers(upstream.mock.calls[0]![1].headers);
		expect(sent.get("authorization")).toMatch(
			/^AWS4-HMAC-SHA256 Credential=FICTIONALKEYID0001\/\d{8}\/us-east-1\/bedrock-mantle\//,
		);
		expect(sent.get("x-api-key")).toBeNull();
		// The relay wrote a row per call; settlement adds none for this Attempt.
		const settle = (attemptId: string, model: string) =>
			recordOwnKeyAttemptUsage(context, {
				orgId: org,
				workItemId: work,
				attemptId,
				metadata: { routing: { modelProvider: "key/aws-bedrock", model } },
				runnerMetrics: {
					usage: { input: 100, output: 20 },
					costBasis: "metered_rate",
					estimatedCostUsd: 0.25,
				},
				settledAt: new Date().toISOString(),
			});
		await expect(settle(attempt, claude)).resolves.toEqual({
			recorded: false,
		});
		sqlite.exec("UPDATE tedi_call_costs SET estimated_cost_usd = 0.25");
		// A direct runner on the same key reports its usage at settlement.
		await expect(
			settle("55555555-5555-4555-8555-555555555555", nova),
		).resolves.toEqual({ recorded: true });
		// Chat on the same key, recorded from its AI Gateway log.
		sqlite.exec(`INSERT INTO provider_execution_attempts(id,organization_id,source,idempotency_key,settlement_mode,provider,request_model,gateway_account_id,gateway_id,transport_kind,api_kind,provider_resource,provider_origin,deployment,deployment_scope,authorized_at,send_before,provider_key_id)
			VALUES('chat-execution','${org}','chat','chat-call','external','aws-bedrock','${claude}','gateway-account','gateway','gateway-https','bedrock-messages','123456789012','https://bedrock-mantle.us-east-1.api.aws','${claude}','regional','2026-12-01T00:00:00.000Z','2026-12-01T00:05:00.000Z','key/aws-bedrock')`);
		await insertCallCosts(context.db, [
			{
				id: "chat-row",
				orgId: org,
				gatewayId: "gateway",
				gatewayLogId: "chat-row",
				provider: "aws-bedrock",
				providerResource: key.apiKey.accountId,
				snapshotAt: new Date().toISOString(),
				model: claude,
				estimatedCostUsd: 0.25,
				executionId: "chat-execution",
			},
		]);
		await expect(
			sumProviderKeySpend(context.db, {
				organizationId: org,
				...providerKeySpendAttribution(
					{ "key/aws-bedrock": limited },
					"key/aws-bedrock",
					key.apiKey,
				),
				since: new Date(Date.now() - 3_600_000).toISOString(),
			}),
		).resolves.toEqual({ costUsd: 0.75, calls: 3 });
		expect(await (await relay()).text()).toBe(stream);
		await Promise.all(pending);
		sqlite.exec("UPDATE tedi_call_costs SET estimated_cost_usd = 0.25");
		// The fourth call reached the limit: the next call and credential are refused.
		expect((await relay()).status).toBe(429);
		await expect(issue("relay")).rejects.toThrow(
			"reached its monthly spend limit",
		);
		expect(upstream).toHaveBeenCalledTimes(2);
	});

	it("gives direct AWS credentials for a model the relay cannot run only without a spend limit", async () => {
		const context = fixture({
			modelProvider: "key/aws-bedrock",
			model: "us.amazon.nova-micro-v1:0",
		})("runner");
		mocks.providers.mockResolvedValue({
			"key/aws-bedrock": { ...key, monthlySpendLimitUsd: 50 },
		});
		await expect(call(context)).rejects.toThrow("Choose an Anthropic model");
		expect(mocks.session).not.toHaveBeenCalled();
	});

	it("counts direct Bedrock usage from the meter in covered regions and from settlement elsewhere", async () => {
		const routing = {
			modelProvider: "key/aws-bedrock",
			model: "us.amazon.nova-micro-v1:0",
		};
		const context = fixture(routing)("runner");
		Object.assign(context.env, {
			AWS_BEDROCK_METER_ACCESS_KEY_ID: "meter-key",
			AWS_BEDROCK_METER_SECRET_ACCESS_KEY: "meter-secret",
		});
		mocks.policy.mockResolvedValue({
			bedrockUsageMeter: {
				version: 1,
				accounts: [
					{
						accountId: key.apiKey.accountId,
						organizationId: org,
						regions: [key.apiKey.region],
					},
				],
			},
		});
		const usage = {
			orgId: org,
			workItemId: work,
			attemptId: attempt,
			metadata: { routing },
			runnerMetrics: {
				usage: { input: 100, output: 50 },
				costBasis: "metered_rate",
				estimatedCostUsd: 0.125,
			},
			settledAt: "2026-12-10T00:31:00.000Z",
		};
		await insertCallCosts(context.db, [
			{
				id: "meter-row",
				orgId: org,
				gatewayId: BEDROCK_METER_GATEWAY_ID,
				gatewayLogId: "meter-row",
				provider: "aws-bedrock",
				providerResource: key.apiKey.accountId,
				deployment: key.apiKey.region,
				snapshotAt: "2026-12-10T00:00:00.000Z",
				model: routing.model,
				estimatedCostUsd: 0.125,
				sessionCount: 2,
			},
		]);
		const east = routing.modelProvider;
		const west = "key/aws-bedrock-west";
		const westKey = { ...key, apiKey: { ...key.apiKey, region: "us-west-2" } };
		const providers = { [east]: key, [west]: westKey };
		const spend = (id: string, instance: typeof key.apiKey) =>
			sumProviderKeySpend(context.db, {
				organizationId: org,
				...providerKeySpendAttribution(providers, id, instance),
				since: "2026-12-01T00:00:00.000Z",
			});
		await expect(recordOwnKeyAttemptUsage(context, usage)).resolves.toEqual({
			recorded: false,
		});
		mocks.providers.mockResolvedValue(providers);
		await expect(
			recordOwnKeyAttemptUsage(context, {
				...usage,
				metadata: { routing: { ...routing, modelProvider: west } },
			}),
		).resolves.toEqual({ recorded: true });
		await expect(spend(east, key.apiKey)).resolves.toEqual({
			costUsd: 0.125,
			calls: 2,
		});
		await expect(spend(west, westKey.apiKey)).resolves.toEqual({
			costUsd: 0.125,
			calls: 1,
		});
	});
});
