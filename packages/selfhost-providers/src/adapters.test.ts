import { describe, expect, test } from "vite-plus/test";
import { createEuAiBinding } from "./ai";
import { createUnavailableBrowserBinding } from "./browser";
import {
	type AdapterContext,
	type EuCapability,
	type EuProviderEntry,
	EuResidencyError,
} from "./catalog";
import { createEuEmailBinding } from "./email";
import { createEuVectorIndex } from "./vector";

const NOW = Date.parse("2026-12-08T00:00:00Z");
const entry = (
	capability: EuCapability,
	over: Partial<EuProviderEntry> = {},
): EuProviderEntry => ({
	capability,
	origin: `https://${capability}.eu.example.net`,
	jurisdiction: "eu",
	evidenceRef: "evidence/1",
	expiresAt: "2027-12-08T00:00:00Z",
	enabled: true,
	resource: "dep",
	credentialRef: `${capability.toUpperCase()}_KEY`,
	...over,
});
const secrets = Object.fromEntries(
	["chat", "embeddings", "speech", "ocr", "email", "vector"].map((c) => [
		`${c.toUpperCase()}_KEY`,
		"k",
	]),
);

function harness(catalog: EuProviderEntry[], extraSecrets = secrets) {
	const urls: string[] = [];
	const context: AdapterContext = {
		catalog,
		secrets: extraSecrets,
		now: () => NOW,
		fetch: (async (input: URL | string) => {
			urls.push(String(input));
			return Response.json({
				text: "hi",
				data: [{ embedding: [1, 2] }],
				choices: [{ message: { content: "ok" } }],
				result: [],
				id: "m1",
			});
		}) as typeof fetch,
	};
	return { context, urls };
}

type Call = (context: AdapterContext) => Promise<unknown>;
const audio = [1, 2, 3];
const calls: Record<string, [EuCapability, Call]> = {
	speech: [
		"speech",
		(c) => createEuAiBinding(c).run("@cf/openai/whisper", { audio }),
	],
	embeddings: [
		"embeddings",
		(c) => createEuAiBinding(c).run("@cf/baai/bge-m3", { text: ["a"] }),
	],
	ocr: [
		"ocr",
		(c) => createEuAiBinding(c).run("@cf/example/ocr", { image: "data:x" }),
	],
	chat: [
		"chat",
		(c) => createEuAiBinding(c).run("@cf/openai/gpt-oss-120b", { prompt: "p" }),
	],
	email: [
		"email",
		(c) =>
			createEuEmailBinding(c).send({
				from: "sender@example.invalid",
				to: "rcpt@example.invalid",
				subject: "s",
			}),
	],
	vector: ["vector", (c) => createEuVectorIndex(c).query([1, 2])],
};

describe.each(Object.entries(calls))(
	"%s adapter",
	(_name, [capability, call]) => {
		test("sends only to the EU origin when a verified route exists", async () => {
			const { context, urls } = harness([entry(capability)]);
			await call(context);
			expect(urls).toHaveLength(1);
			expect(new URL(urls[0]!).origin).toBe(
				`https://${capability}.eu.example.net`,
			);
		});

		test("with no EU route it throws and sends nothing (no fallback)", async () => {
			const { context, urls } = harness([]);
			await expect(call(context)).rejects.toMatchObject({
				code: "EU_PROVIDER_POOL_REQUIRED",
				providerRequestSent: false,
			});
			expect(urls).toEqual([]);
		});

		test.each([
			["disabled", { enabled: false }],
			["expired", { expiresAt: "2026-01-01T00:00:00Z" }],
			["plain http", { origin: "http://x.eu.example.net" }],
			["non-eu jurisdiction", { jurisdiction: "us" as "eu" }],
			["without evidence", { evidenceRef: " " }],
		])("an entry that is %s is not used", async (_label, over) => {
			const { context, urls } = harness([entry(capability, over)]);
			await expect(call(context)).rejects.toMatchObject({
				code: "EU_PROVIDER_ROUTE_REQUIRED",
			});
			expect(urls).toEqual([]);
		});

		test("a missing credential stops the call before any request", async () => {
			const { context, urls } = harness([entry(capability)], {});
			await expect(call(context)).rejects.toMatchObject({
				code: "EU_PROVIDER_CREDENTIAL_REQUIRED",
			});
			expect(urls).toEqual([]);
		});
	},
);

describe("model and browser refusals", () => {
	test("a model without an EU equivalent is refused even when other EU routes exist", async () => {
		const { context, urls } = harness([entry("chat")]);
		await expect(
			createEuAiBinding(context).run("@cf/deepgram/aura-1", {}),
		).rejects.toBeInstanceOf(EuResidencyError);
		await expect(
			createEuAiBinding(context).run("gpt-4o", {}),
		).rejects.toMatchObject({ code: "EU_PROVIDER_ROUTE_REQUIRED" });
		expect(urls).toEqual([]);
	});

	test("an entry for another capability does not serve this one", async () => {
		const { context, urls } = harness([entry("chat")]);
		await expect(
			createEuAiBinding(context).run("@cf/openai/whisper", { audio }),
		).rejects.toMatchObject({ code: "EU_PROVIDER_POOL_REQUIRED" });
		expect(urls).toEqual([]);
	});

	test("browser rendering is unavailable with a clear error", async () => {
		const browser = createUnavailableBrowserBinding();
		await expect(browser.launch()).rejects.toThrow(
			/Browser rendering is unavailable/,
		);
		await expect(browser.fetch()).rejects.toMatchObject({
			providerRequestSent: false,
		});
	});

	test("a redirect is not followed off the approved origin", async () => {
		const init: RequestInit[] = [];
		const { context } = harness([entry("email")]);
		context.fetch = (async (_u: URL | string, i?: RequestInit) => {
			init.push(i ?? {});
			return Response.json({ id: "1" });
		}) as typeof fetch;
		await createEuEmailBinding(context).send({
			from: "sender@example.invalid",
			to: "rcpt@example.invalid",
			subject: "s",
		});
		expect(init[0]?.redirect).toBe("error");
	});
});
