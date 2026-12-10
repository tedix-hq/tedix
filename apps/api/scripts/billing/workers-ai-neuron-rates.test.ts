import { readFileSync } from "node:fs";
import { describe, expect, it } from "vite-plus/test";
import {
	buildWorkersAiNeuronRatePublications,
	EVIDENCE_PATH,
} from "./workers-ai-neuron-rates";

// Fictional identifiers; live ones are passed on the command line.
const accountId = "0123456789abcdef0123456789abcdef";
const priorId = "00000000-0000-4000-8000-000000000001";
const evidence = readFileSync(EVIDENCE_PATH);
const build = () =>
	buildWorkersAiNeuronRatePublications(evidence, {
		accountId,
		effectiveFrom: "2026-11-20T00:00:00Z",
		supersedes: {
			"@cf/moonshotai/kimi-k2.7-code": {
				id: priorId,
				effectiveFrom: "2026-11-07T20:58:00.000Z",
			},
		},
	});

describe("Workers AI Neuron rate publications", () => {
	it("derives published rates from the reviewed Neuron table", () => {
		const byModel = Object.fromEntries(
			build().map((row) => [row.modelId, row]),
		);
		expect(byModel["@cf/cloudflare/clef-flash"]).toMatchObject({
			inputMicrousdPerMillion: 38005,
			cacheReadMicrousdPerMillion: 38005,
			cacheWriteMicrousdPerMillion: 38005,
			outputMicrousdPerMillion: 0,
			effectiveFrom: "2026-11-20T00:00:00.000Z",
			supersedesRateVersionId: null,
		});
		expect(byModel["@cf/moonshotai/kimi-k2.7-code"]).toMatchObject({
			inputMicrousdPerMillion: 950004,
			cacheReadMicrousdPerMillion: 190003,
			cacheWriteMicrousdPerMillion: 950004,
			outputMicrousdPerMillion: 3999996,
			effectiveFrom: "2026-11-07T20:58:00.000Z",
			supersedesRateVersionId: priorId,
		});
	});

	it("refuses a correction without the version it supersedes", () =>
		expect(() =>
			buildWorkersAiNeuronRatePublications(evidence, {
				accountId,
				effectiveFrom: "2026-11-20T00:00:00Z",
				supersedes: {},
			}),
		).toThrow(/needs --supersede/));
});
