import { afterEach, beforeAll, describe, expect, it, vi } from "vite-plus/test";
import { loadD1ClientFactory } from "@tedix/db/d1-client-factory";
import { createD1Facade } from "@tedix/db/test/d1-facade";
import { createMigratedSqlite } from "@tedix/db/test/migrated-sqlite";
import {
	convertDocumentToMarkdown,
	DocumentConversionRefusal,
} from "./document-conversion";

const mocks = vi.hoisted(() => ({ policy: vi.fn() }));
vi.mock("@tedix/db/queries/runner-policy", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getOrganizationRunnerPolicy: mocks.policy,
	getTedixCreditsOff: async (_db: unknown, organizationId: string) =>
		(await mocks.policy(_db, organizationId))?.tedixCredits === "off",
}));
vi.mock("@tedix/db/queries/organization-secrets", async (original) => ({
	...(await original<Record<string, unknown>>()),
	getOrgSecret: async () => ({ encryptedValue: "sealed" }),
}));
vi.mock("@tedix/db/utils/secrets-encryption", async (original) => ({
	...(await original<Record<string, unknown>>()),
	decryptSecret: async () => "fictional-workers-key",
}));

const ORG = "org-1";
const NOW = Date.parse("2026-07-27T12:00:00.000Z");
const file = {
	name: "brief.pdf",
	blob: new Blob(["%PDF-1.7"], { type: "application/pdf" }),
};
const ownWorkersAi = (extra: Record<string, unknown> = {}) => ({
	"key/workers-ai": {
		name: "Team Workers AI",
		kind: "api_key",
		enabled: true,
		billing: "Your own Cloudflare account",
		apiKey: {
			vendor: "workers-ai",
			accountId: "fictional-account",
			secretRef: "PROVIDER_WORKERS_AI_KEY",
		},
		efforts: [],
		models: {},
		...extra,
	},
});

beforeAll(async () => {
	await loadD1ClientFactory();
});
afterEach(() => vi.resetAllMocks());

function setup(policy: Record<string, unknown>) {
	mocks.policy.mockResolvedValue(policy);
	const sqlite = createMigratedSqlite({ foreignKeys: false });
	sqlite.exec(
		`INSERT INTO organizations (id, name, slug) VALUES ('${ORG}', 'Fictional team', 'fictional-team')`,
	);
	const ai = {
		toMarkdown: vi.fn(async () => ({
			format: "markdown",
			data: "# brief\n### Page 1\nTedix binding text",
			tokens: 7,
		})),
	};
	const env = {
		DB: createD1Facade(sqlite) as unknown as D1Database,
		SECRETS_MASTER_KEY: "fictional-master-key",
		AI: ai as unknown as Pick<Ai, "toMarkdown">,
	};
	const receipts = () =>
		sqlite
			.prepare(
				"SELECT gateway_id, source, provider, provider_resource, model, total_tokens, estimated_cost_usd, success FROM tedi_call_costs WHERE org_id = ?",
			)
			.all(ORG);
	return { sqlite, env, ai, receipts };
}

describe("document conversion admission", () => {
	it("runs on the organization's own Workers AI key and writes a receipt that counts toward the key", async () => {
		const { env, ai, receipts } = setup({ providers: ownWorkersAi() });
		const fetchImpl = vi.fn(async (url: string | URL | Request) => {
			expect(String(url)).toBe(
				"https://api.cloudflare.com/client/v4/accounts/fictional-account/ai/tomarkdown",
			);
			return Response.json({
				success: true,
				result: [
					{
						format: "markdown",
						data: "# brief\n### Page 1\nOwn key text",
						tokens: 12,
					},
				],
			});
		}) as unknown as typeof fetch;

		const converted = await convertDocumentToMarkdown(
			env,
			{ organizationId: ORG, surface: "workspace-file" },
			file,
			{ fetchImpl, nowMs: () => NOW },
		);

		expect(converted).toMatchObject({
			data: "# brief\n### Page 1\nOwn key text",
			providerId: "key/workers-ai",
			payer: "tenant",
		});
		expect(ai.toMarkdown).not.toHaveBeenCalled();
		expect(
			(fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls[0]![1],
		).toMatchObject({
			headers: { Authorization: "Bearer fictional-workers-key" },
		});
		expect(receipts()).toEqual([
			{
				gateway_id: "provider-document",
				source: "key/workers-ai:document:workspace-file",
				provider: "workers-ai",
				provider_resource: "fictional-account",
				model: "tomarkdown",
				total_tokens: 12,
				estimated_cost_usd: 0,
				success: 1,
			},
		]);
	});

	it("logs only safe metadata when a provider fails, then falls back", async () => {
		const { env } = setup({
			providers: ownWorkersAi(),
			providerFallback: "tedix_included",
		});
		const fetchImpl = vi.fn<typeof fetch>().mockRejectedValue(
			new TypeError("Private provider response", {
				cause: new Error("Private document data"),
			}),
		);
		using warn = vi.spyOn(console, "warn").mockImplementation(() => {});

		await expect(
			convertDocumentToMarkdown(
				env,
				{ organizationId: ORG, surface: "workspace-file" },
				file,
				{ fetchImpl, nowMs: () => NOW },
			),
		).resolves.toMatchObject({ providerId: "tedix/workers-ai" });
		expect(warn).toHaveBeenCalledWith(
			"Document conversion provider call failed",
			{
				providerId: "key/workers-ai",
				exception: { type: "TypeError", cause: { type: "Error" } },
			},
		);
	});

	it("aborts the REST fetch without sending the PDF to a fallback provider", async () => {
		const { env, ai, receipts } = setup({
			providers: ownWorkersAi(),
			providerFallback: "tedix_included",
		});
		const controller = new AbortController();
		const started = Promise.withResolvers<AbortSignal | null | undefined>();
		const fetchImpl = vi.fn<typeof fetch>((_url, init) => {
			started.resolve(init?.signal);
			return new Promise((_resolve, reject) => {
				init?.signal?.addEventListener(
					"abort",
					() => reject(init.signal?.reason),
					{ once: true },
				);
			});
		});
		const conversion = convertDocumentToMarkdown(
			env,
			{ organizationId: ORG, surface: "workspace-file" },
			file,
			{ fetchImpl, signal: controller.signal, nowMs: () => NOW },
		);

		expect(await started.promise).toBe(controller.signal);
		controller.abort(new DOMException("Timed out", "TimeoutError"));
		await expect(conversion).rejects.toBe(controller.signal.reason);
		expect(ai.toMarkdown).not.toHaveBeenCalled();
		expect(receipts()).toEqual([]);
	});

	it("refuses without sending the document when the own key is at its limit and Tedix credits are off", async () => {
		const { sqlite, env, ai, receipts } = setup({
			providers: ownWorkersAi({ monthlySpendLimitUsd: 1 }),
			tedixCredits: "off",
		});
		sqlite
			.prepare(
				`INSERT INTO tedi_call_costs (id, org_id, gateway_log_id, gateway_id, snapshot_at, model, provider, session_type, source, estimated_cost_usd, session_count)
				VALUES ('spent', ?, 'provider-test:spent', 'provider-test', ?, '@cf/meta/llama', 'workers-ai', 'kernel', 'key/workers-ai:test', 1.5, 1)`,
			)
			.run(ORG, new Date(NOW - 60_000).toISOString());
		const fetchImpl = vi.fn() as unknown as typeof fetch;

		const refused = await convertDocumentToMarkdown(
			env,
			{ organizationId: ORG, surface: "drive-pdf" },
			file,
			{ fetchImpl, nowMs: () => NOW },
		).catch((error: unknown) => error);

		expect(refused).toBeInstanceOf(DocumentConversionRefusal);
		expect(refused).toMatchObject({ code: "provider_spend_limit_reached" });
		expect(fetchImpl).not.toHaveBeenCalled();
		expect(ai.toMarkdown).not.toHaveBeenCalled();
		expect(receipts()).toHaveLength(1);
	});

	it("runs on Tedix's binding without an own key and attributes the receipt to the organization", async () => {
		const { env, ai, receipts } = setup({});

		const converted = await convertDocumentToMarkdown(
			env,
			{ organizationId: ORG, surface: "content-ingest" },
			file,
			{ nowMs: () => NOW },
		);

		expect(converted).toMatchObject({
			providerId: "tedix/workers-ai",
			payer: "tedix",
		});
		expect(ai.toMarkdown).toHaveBeenCalledOnce();
		expect(receipts()).toEqual([
			expect.objectContaining({
				gateway_id: "tedix-document",
				source: "tedix/workers-ai:document:content-ingest",
				total_tokens: 7,
			}),
		]);
	});
});
