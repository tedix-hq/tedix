import type { Fact } from "@tedix/api-contract/schemas/memory-graph";
import { RATIONALE_OUTCOME_STATUSES } from "@tedix/api-contract/constants/enums";
import type { RationaleRecord } from "@tedix/api-contract/schemas/rationale-records";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { decisionRow } from "./memory-browser";
import { ObservationEvidence } from "./memory-observations";

vi.mock("@/lib/api", () => ({ osApi: {} }));
vi.mock("./memory-causal-chain", () => ({ MemoryCausalChain: () => null }));
vi.mock("./memory-similar-decisions", () => ({
	MemorySimilarDecisions: () => null,
}));

function record(outcomeStatus: RationaleRecord["outcomeStatus"]) {
	return {
		id: "d1",
		action: "Ship it",
		rationale: "Because",
		outcome: null,
		outcomeStatus,
		confidence: 0.9,
		evidence: {},
		runId: null,
		proofRef: null,
		createdAt: "2026-01-01T00:00:00Z",
		completedAt: null,
	} as unknown as RationaleRecord;
}

function observation(state: string) {
	return {
		id: "f1",
		confidence: 0.8,
		content: "Prefers short replies",
		metadata: {
			consolidation: {
				version: 1,
				kind: "observation",
				entityKey: "e",
				topicKey: null,
				revision: 1,
				fingerprint: "x",
				state,
				evidence: { version: 1, sources: [], supportCount: 1, state: "live" },
				sourceHashes: {},
				scope: { tediId: null, visibility: null, memoryScope: null },
				observationIds: [],
				firstSeen: null,
				lastSeen: null,
				previousVersionId: null,
				refresh: {
					at: "2026-01-01T00:00:00Z",
					reason: "new_evidence",
					sourceFactIds: [],
					removedSourceFactIds: [],
					previousText: null,
				},
			},
		},
	} as unknown as Fact;
}

it("labels decision outcomes with capitalised words", () => {
	for (const status of RATIONALE_OUTCOME_STATUSES) {
		const row = decisionRow(record(status));
		const label = status[0]!.toUpperCase() + status.slice(1);
		expect(row.source).toBe(label);
		expect(renderToStaticMarkup(<>{row.details}</>)).toContain(
			`Outcome: ${label}`,
		);
	}
});

it("keeps decision evidence JSON closed and hides raw run ids", () => {
	const html = renderToStaticMarkup(
		<>
			{
				decisionRow({
					...record("succeeded" as RationaleRecord["outcomeStatus"]),
					evidence: { marker: "evidence-json" },
					runId: "kernel-run-123",
				}).details
			}
		</>,
	);
	expect(html).not.toContain("evidence-json");
	expect(html).not.toContain("kernel-run-123");
});

it("labels observation states with capitalised words", () => {
	for (const [state, label] of [
		["live", "Live"],
		["disputed", "Disputed"],
		["retracted", "Retracted"],
		["held", "Held"],
	] as const) {
		const html = renderToStaticMarkup(
			<ObservationEvidence fact={observation(state)} />,
		);
		expect(html).toContain(`>${label}<`);
		expect(html).not.toContain(`>${state}<`);
	}
});
