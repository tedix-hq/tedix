import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { HarnessVersion } from "@tedix/api-contract/schemas/harness-version";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { HarnessHistory } from "./harness-history";

const api = vi.hoisted(() => ({
	role: "member",
	versions: vi.fn(),
	runs: vi.fn(),
	compare: vi.fn(),
	summary: vi.fn(),
	traces: vi.fn(),
	results: vi.fn(),
	promote: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: { harness: { promoteHarnessVersion: api.promote } },
}));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: { harness: { key: () => ["harness"] } },
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: { authority: { role: api.role } } }),
}));
vi.mock("@/lib/query-options/harness", () => {
	const options =
		(name: string, query: (...ids: string[]) => unknown) =>
		(...ids: string[]) => ({
			queryKey: ["harness", name, ...ids],
			queryFn: () => query(...ids),
		});
	return {
		harnessVersionsQueryOptions: options("versions", api.versions),
		harnessEvalRunsQueryOptions: options("runs", api.runs),
		harnessCompareQueryOptions: options("compare", api.compare),
		harnessEvalSummaryQueryOptions: options("summary", api.summary),
		harnessTraceBundlesQueryOptions: options("traces", api.traces),
		harnessEvalResultsQueryOptions: options("results", api.results),
	};
});

const version: HarnessVersion = {
	id: "version-2",
	version: "2",
	tediId: "tedi-1",
	orgId: "org-1",
	promotionStatus: "proposed",
	createdAt: "2026-01-02T00:00:00Z",
	components: { model: "new-model" },
};

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

beforeEach(() => {
	vi.resetAllMocks();
	api.role = "member";
	api.versions.mockResolvedValue({ versions: [version] });
	api.runs.mockResolvedValue({ runs: [] });
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	host.remove();
});

async function renderHistory() {
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<HarnessHistory tediId={version.tediId} />
			</QueryClientProvider>,
		),
	);
	await vi.waitFor(() => {
		expect(
			host.querySelector('[data-harness-version="version-2"]'),
		).not.toBeNull();
	});
}

async function clickButton(label: string) {
	const button = [...host.querySelectorAll("button")].find(
		(candidate) => candidate.textContent?.trim() === label,
	);
	if (!button) throw new Error(`Missing button: ${label}`);
	await act(async () => button.click());
}

it("loads version evidence and matching eval cases only when expanded", async () => {
	const run = {
		id: "eval-1",
		harnessVersionId: version.id,
		lane: "validation",
		taskSetId: "tasks-1",
		total: 1,
		passed: 1,
		meanScore: 1,
		eligible: true,
		createdAt: version.createdAt,
	};
	const result = {
		id: "matching-case",
		lane: run.lane,
		taskSetId: run.taskSetId,
		passed: true,
		score: 1,
		createdAt: run.createdAt,
	};
	api.runs.mockResolvedValue({ runs: [run] });
	api.compare.mockResolvedValue({
		base: { version: "1" },
		componentDiffs: [
			{
				component: "model",
				status: "changed",
				base: "old-model",
				candidate: "new-model",
			},
		],
	});
	api.summary.mockResolvedValue({
		gate: { eligible: false, reasons: ["Needs more runs"] },
		summary: { passedCount: 1, failedCount: 0, latestScore: 1 },
	});
	api.traces.mockResolvedValue({
		bundles: [
			{
				id: "trace-1",
				runId: "run-1",
				outcome: "success",
				createdAt: run.createdAt,
			},
		],
	});
	api.results.mockResolvedValue({
		results: [result, { ...result, id: "different-lane", lane: "search" }],
	});

	await renderHistory();
	for (const query of [api.compare, api.summary, api.traces, api.results]) {
		expect(query).not.toHaveBeenCalled();
	}
	expect(host.querySelector('[data-slot="harness-advance"]')).toBeNull();

	await clickButton("Details and recent runs");
	await clickButton("Show results");
	await vi.waitFor(() => {
		expect(
			host.querySelector('[data-component-diff="model"]')?.textContent,
		).toContain("old-model → new-model");
		expect(
			host.querySelector('[data-trace-bundle="trace-1"]')?.textContent,
		).toContain("Succeeded");
		expect(
			host.querySelector('[data-slot="harness-gate"]')?.textContent,
		).toContain("Needs more runs");
		expect(
			host.querySelector('[data-eval-result="matching-case"]'),
		).not.toBeNull();
	});
	expect(host.querySelector('[data-eval-result="different-lane"]')).toBeNull();
	expect(api.results).toHaveBeenCalledWith(version.tediId, version.id);
});

it("advances an owner's version only after confirmation and refreshes its status", async () => {
	api.role = "owner";
	api.versions.mockResolvedValueOnce({ versions: [version] });
	api.versions.mockResolvedValue({
		versions: [{ ...version, promotionStatus: "evaluated" }],
	});
	api.promote.mockResolvedValue({
		decision: { applied: true, nextStatus: "evaluated", reasons: [] },
	});

	await renderHistory();
	await clickButton("Advance one step");
	expect(api.promote).not.toHaveBeenCalled();
	await clickButton("Advance");

	await vi.waitFor(() => {
		expect(
			host
				.querySelector('[data-harness-version="version-2"]')
				?.getAttribute("data-status"),
		).toBe("evaluated");
		expect(
			host.querySelector('[data-slot="harness-advance-result"]')?.textContent,
		).toBe("Moved to Evaluated.");
	});
	expect(api.promote).toHaveBeenCalledExactlyOnceWith({
		harnessVersionId: version.id,
	});
});
