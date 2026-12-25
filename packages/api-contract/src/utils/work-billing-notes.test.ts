import { describe, expect, it } from "vite-plus/test";
import {
	publicRoutingNote,
	publicWorkMetadata,
	publicWorkResponse,
	publicWorkText,
} from "./work-billing-notes";

// Every figure in these fixtures is invented.
const FIGURE = /98765|43\.21|\b61\b/;
const RECEIPT = {
	workVersion: 3,
	decider: "Clef",
	selected: { executor: "codex", model: "example-model", effort: "high" },
	routingMode: { mode: "adaptive", source: "organization" },
	routeReason: {
		probability: 0.8,
		cutoff: 0.5,
		refused: [{ route: "t3", why: "61% of its weekly allowance used" }],
	},
	scoring: { summary: "98765 USD", choices: [{ expectedCostUsd: 98765 }] },
	reason: "43.21 USD of credits left",
};
const NOTE = `Clef chose Codex on example-model at high effort, 80% likely: Allowance pacing chose it (Example: $43.21 left). Routing model x, 12 ms.\nRunner choice: ${JSON.stringify(RECEIPT)}`;

describe("billing figures in Work notes", () => {
	it("keeps the pick and a receipt the runner can resume from", () => {
		const note = publicWorkText(NOTE);
		expect(note).not.toMatch(FIGURE);
		const [summary, receipt] = note.split("\n");
		expect(summary).toBe("Clef chose Codex on example-model at high effort.");
		expect(JSON.parse(receipt!.slice("Runner choice: ".length))).toMatchObject({
			workVersion: 3,
			selected: RECEIPT.selected,
			routingMode: RECEIPT.routingMode,
			routeReason: { probability: 0.8, cutoff: 0.5 },
		});
		// Notes are projected when stored and again when read.
		expect(publicWorkText(note)).toBe(note);
		expect(publicWorkText(NOTE.slice(0, -40))).toBe(summary);
	});

	it.each([
		"The runner has $43.21 left.",
		"This attempt cost 43.21 USD",
		"balance: 98765",
		"Codex: 61% remaining",
		"It used 61 % of the weekly allowance; retrying.",
		"98765 credits spent",
		'Result {"expectedCostUsd":98765,"allowance":{"used":61}}',
	])("withholds a quoted reading: %s", (text) => {
		const shown = publicWorkText(text);
		expect(shown).not.toMatch(FIGURE);
		expect(shown).toContain("/usage");
		expect(publicWorkText(shown)).toBe(shown);
	});

	it.each([
		"Quote for the client: $500 for the poster.",
		"98% of tests pass; 12 files changed in 61 seconds.",
		"Clef chose Codex on example/model-6.2 at default effort.",
		"Commit 98765ab fixes the credit note form.",
	])("leaves other text alone: %s", (text) => {
		expect(publicWorkText(text)).toBe(text);
		expect(publicRoutingNote("Clef chose nothing yet")).toBeNull();
	});

	it("projects nested metadata and keeps what the runner acts on", () => {
		const metadata = {
			runnerLimits: { maxTokens: 98765 },
			laneResult: { outcomeText: "Set the model budget: spend $43.21" },
			routing: {
				executor: "codex",
				clef: { scoring: 98765 },
				balance: { remainingUsd: 98765 },
			},
			audit: [{ note: "balance: 98765", costMicros: 98765, status: "ok" }],
			usage: { inputTokens: 1200, costUsd: 98765 },
			planUsage: { windows: [{ usedPercent: 61 }] },
			runnerSubscription: { window: "Weekly", before: 61, after: 61 },
			usageReported: false,
		};
		expect(publicWorkMetadata(metadata)).toEqual({
			runnerLimits: { maxTokens: 98765 },
			laneResult: metadata.laneResult,
			routing: { executor: "codex" },
			audit: [{ note: "balance: [see /usage]", status: "ok" }],
			usage: { inputTokens: 1200 },
			usageReported: false,
		});
		const response = publicWorkResponse({
			description: "Keep model spend under $43.21",
			comments: [{ body: NOTE, metadata: { balance: 98765 } }],
		});
		expect(response.description).toBe("Keep model spend under $43.21");
		expect(JSON.stringify(response.comments)).not.toMatch(FIGURE);
	});
});
