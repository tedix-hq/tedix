import { modelCatalogEntry } from "@tedix/api-contract/test/model-catalog";
import { describe, expect, it } from "vite-plus/test";

import { chatModelRefFromRuntimeOverrides as parseChatModelRef } from "../../../lib/tedi-model-overrides";
import { TediModelPolicyResponseSchema } from "@tedix/api-contract/schemas/tedi";

const catalog = [
	"azure-openai/gpt-5.6-terra",
	"azure-openai/gpt-6-luna",
	"workers-ai/@cf/openai/gpt-oss-120b",
	"cloudflare/auto",
].map((ref) => modelCatalogEntry(ref));
const chatModelRefFromRuntimeOverrides = (
	value: Record<string, unknown> | null | undefined,
) => parseChatModelRef(value, catalog);
describe("model generation response contract", () => {
	it("preserves explicit generation settings alongside a model override", () => {
		const response = {
			chatModelRef: "azure-openai/gpt-5.6-terra",
			synthesisModelRef: "azure-openai/gpt-6-luna",
			cronModelRef: "cloudflare/auto",
			observerModelRef: "cloudflare/auto",
			generation: {
				chat: { reasoningEffort: "high", maxOutputTokens: 32_000 },
				cron: { reasoningEffort: "low" },
			},
		};
		expect(TediModelPolicyResponseSchema.parse(response)).toEqual(response);
	});
	it("rejects unsupported settings rather than silently stripping them", () => {
		expect(() =>
			TediModelPolicyResponseSchema.parse({
				chatModelRef: null,
				cronModelRef: null,
				observerModelRef: null,
				generation: { chat: { thinking: "high" } },
			}),
		).toThrow();
	});
});

function overridesWithPrimary(primary: unknown): Record<string, unknown> {
	return { agents: { defaults: { model: { primary } } } };
}

describe("chatModelRefFromRuntimeOverrides", () => {
	it("rejects removed noncanonical provider aliases", () => {
		expect(
			chatModelRefFromRuntimeOverrides(
				overridesWithPrimary("azure-openai-responses/gpt-5.6-terra"),
			),
		).toBeNull();
	});

	it("rejects refs that are not in the cognition catalog", () => {
		expect(
			chatModelRefFromRuntimeOverrides(
				overridesWithPrimary("azure-openai/gpt-9-imaginary"),
			),
		).toBeNull();
	});

	it("stops a choice whose own provider went, also when Tedix offers the model", () => {
		const own = "azure-openai/gpt-5.6-terra";
		const marked = (primary: string) => ({
			agents: { defaults: { model: { primary, ownRef: own } } },
		});
		// No catalog has this gateway, so the runtime stops with a plain message.
		expect(chatModelRefFromRuntimeOverrides(marked(own))).toBe(
			"gateway/none/gpt-5.6-terra",
		);
		expect(
			parseChatModelRef(marked(own), [
				{ ...modelCatalogEntry(own), payer: "tenant" },
			]),
		).toBe(own);
		// A model chosen since then is a new choice.
		expect(
			chatModelRefFromRuntimeOverrides(marked("azure-openai/gpt-6-luna")),
		).toBe("azure-openai/gpt-6-luna");
	});
});
