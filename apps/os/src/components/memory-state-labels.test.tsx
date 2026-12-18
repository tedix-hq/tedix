import type { Fact } from "@tedix/api-contract/schemas/memory-graph";
import { RATIONALE_OUTCOME_STATUSES } from "@tedix/api-contract/constants/enums";
import type { RationaleRecord } from "@tedix/api-contract/schemas/rationale-records";
import type { Rule } from "@tedix/api-contract/schemas/rules";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { memorySearchSchema } from "@/lib/memory-browser";
import { MemoryBrowser } from "./memory-browser";
import { decisionRow } from "./memory-browser-rows";
import { ObservationEvidence } from "./memory-observations";
import { MemoryRuleActions } from "./memory-rule-editor";

const { listRules, listLessons } = vi.hoisted(() => ({
	listRules: vi.fn(),
	listLessons: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		rules: {
			list: listRules,
			create: vi.fn(),
			update: vi.fn(),
			retire: vi.fn(),
			restore: vi.fn(),
			approve: vi.fn(),
		},
		agentTurnTriage: { listLessons },
		memoryGraph: {
			browse: vi.fn(),
			listDomains: vi.fn(),
			optimize: { backlog: vi.fn() },
		},
		knowledge: { list: vi.fn() },
		rationaleRecords: { list: vi.fn(), getById: vi.fn() },
	},
}));
vi.mock("./lesson-effectiveness", () => ({ LessonEffectiveness: () => null }));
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

it("retries a failed evidence lookup from the open rule details", async () => {
	const rule = {
		id: "rule-1",
		text: "Keep decision records",
		state: "active",
		origin: "written",
		scope: "personal",
		revision: 1,
		createdAt: "2026-01-01T00:00:00Z",
	};
	listRules.mockResolvedValue({ rules: [rule] });
	listLessons
		.mockRejectedValueOnce(new Error("Evidence lookup failed"))
		.mockResolvedValueOnce({ lessons: [] });
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<MemoryBrowser
						search={memorySearchSchema.parse({ tab: "rules", detail: rule.id })}
						onSearch={() => {}}
					/>
				</QueryClientProvider>,
			);
		});
		const dialog = await vi.waitFor(() => {
			const dialog = document.querySelector('[role="dialog"]');
			expect(dialog?.textContent).toContain("Rule evidence is unavailable");
			return dialog!;
		});
		expect(dialog.textContent).toContain(rule.text);
		expect(dialog.textContent).not.toContain("No source quotes recorded.");
		expect(dialog.textContent).not.toContain("No decision history recorded.");

		await act(async () => {
			const retry = [...dialog.querySelectorAll("button")].find(
				(button) => button.textContent === "Retry",
			);
			expect(retry).toBeDefined();
			retry?.click();
		});
		await vi.waitFor(() => {
			expect(dialog.textContent).not.toContain("Rule evidence is unavailable");
			expect(dialog.textContent).toContain("No source quotes recorded.");
		});
		expect(listLessons).toHaveBeenCalledTimes(2);
		expect(listRules).toHaveBeenCalledTimes(1);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("opens the rule editor with the latest text after a prop update", async () => {
	const rule: Rule = {
		id: "rule-1",
		text: "Keep decision records",
		scope: "personal",
		ownerUserId: null,
		origin: "written",
		state: "active",
		reviewStatus: null,
		revision: 1,
		reason: null,
		source: null,
		createdAt: null,
		updatedAt: null,
		history: [],
	};
	const updatedRule = { ...rule, text: "Link decision records", revision: 2 };
	const client = new QueryClient();
	const host = document.createElement("div");
	const root = createRoot(host);
	const renderRule = (rule: Rule) =>
		act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<MemoryRuleActions rule={rule} />
				</QueryClientProvider>,
			),
		);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	try {
		await renderRule(rule);
		await renderRule(updatedRule);
		await act(async () => {
			const edit = [...host.querySelectorAll("button")].find(
				(button) => button.textContent === "Edit",
			);
			expect(edit).toBeDefined();
			edit?.click();
		});
		expect(host.querySelector("textarea")?.value).toBe(updatedRule.text);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		vi.unstubAllGlobals();
	}
});
