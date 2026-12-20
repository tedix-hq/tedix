import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type {
	MemoryHealthFindingSample,
	MemoryHealthFindings,
} from "@tedix/api-contract/schemas/memory-graph";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vite-plus/test";
import { memoryHealthFindingsQueryOptions } from "@/lib/query-options/memory";
import { MemoryHealthFindingsSection } from "./memory-health-findings";

vi.mock("@/lib/api", () => ({
	osApi: { memoryGraph: { healthFindings: vi.fn() } },
}));

const sample: MemoryHealthFindingSample = {
	factId: "fact-1",
	tediId: null,
	text: "Prefer short replies",
	detail: "Not retrieved recently",
	confidence: 0.8,
	source: "Team handbook",
	sourceUrl: null,
	sourceSessionId: null,
	reviewStatus: null,
	createdAt: null,
	lastVerifiedAt: null,
	lastAccessedAt: null,
};

function renderFindings(samples: MemoryHealthFindingSample[]) {
	const client = new QueryClient();
	const findings: MemoryHealthFindings = {
		checkedAt: "2026-01-01T00:00:00Z",
		unusedDays: 30,
		staleDays: 90,
		orphanWindow: 500,
		note: "",
		graphLayer: { configured: true },
		findings: [
			{ kind: "unused", count: samples.length, capped: false, samples },
		],
	};
	client.setQueryData(memoryHealthFindingsQueryOptions().queryKey, findings);
	const container = document.createElement("div");
	container.innerHTML = renderToStaticMarkup(
		<QueryClientProvider client={client}>
			<MemoryHealthFindingsSection />
		</QueryClientProvider>,
	);
	return container;
}

it("shows a single org-wide sample with its provenance popover trigger", () => {
	const row = renderFindings([sample]).querySelector(
		'[data-slot="memory-health-sample"]',
	);
	expect(row?.textContent).toContain("Org-wide fact");
	expect(
		row?.querySelector(
			'button[aria-label="Why do we believe this: Prefer short replies"]',
		),
	).not.toBeNull();
});

it("groups whitespace variants and keeps each record's provenance", () => {
	const rows = renderFindings([
		sample,
		{
			...sample,
			factId: "fact-2",
			text: "Prefer  short replies",
			source: null,
		},
	]).querySelectorAll('[data-slot="memory-health-sample"]');

	expect(rows).toHaveLength(1);
	expect(rows[0]!.querySelector("button")?.textContent).toContain("2 sources");
	const records = rows[0]!.querySelectorAll("li");
	expect(records).toHaveLength(2);
	expect(records[0]!.textContent).toContain("Source: Team handbook");
	expect(records[1]!.textContent).toContain(
		"No source was recorded for this fact",
	);
});
