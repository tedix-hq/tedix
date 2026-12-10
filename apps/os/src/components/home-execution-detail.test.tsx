import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";

const reads = vi.hoisted(() => ({ run: vi.fn(), trace: vi.fn() }));
vi.mock("@/lib/os-query-options", () => ({
	homeRunQueryOptions: (runId: string) => ({
		queryKey: ["run", runId],
		queryFn: () => reads.run(runId),
	}),
	homeRunTraceQueryOptions: (runId: string) => ({
		queryKey: ["trace", runId],
		queryFn: () => reads.trace(runId),
	}),
	homeChildRunEvidenceQueryOptions: () => ({
		queryKey: ["child"],
		queryFn: async () => ({}),
	}),
	osQuery: {
		kernelRuntime: {
			readRunEvents: {
				queryOptions: () => ({
					queryKey: ["events"],
					queryFn: async () => ({ events: [] }),
				}),
			},
		},
	},
}));
vi.mock("@/lib/use-tedi-names", () => ({ useTediNames: () => ({}) }));
// A settled charge shows as a share of a fictional 1,000 monthly credits.
vi.mock("@/lib/use-credit-share", async () => {
	const { usagePercent, formatUsagePercent } =
		await import("@/lib/billing-credits");
	return {
		useCreditShare: (credits: number | null | undefined) =>
			credits == null
				? null
				: {
						percent: usagePercent(credits, 1_000),
						label: formatUsagePercent(credits, 1_000),
					},
	};
});
vi.mock("@tanstack/react-router", () => ({
	Link: ({ children }: { children?: unknown }) => <a>{children as never}</a>,
}));
vi.mock("@/components/artifact-release-review", () => ({
	ArtifactReleaseReview: () => null,
}));
vi.mock("@/components/chat-cards", () => ({
	compactPreview: () => null,
	RunStatusChip: ({ status }: { status: string }) => <span>{status}</span>,
}));

import { HomeExecutionDetailView } from "./home-execution-detail";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const RUN_ID = "11111111-1111-4111-8111-111111111111";
let root: Root;
let host: HTMLDivElement;
async function flush() {
	await act(async () => {
		for (let i = 0; i < 6; i++)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});
}
beforeEach(() => {
	vi.resetAllMocks();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(() => {
	act(() => root.unmount());
	host.remove();
});

it("shows the delegated run's settled cost instead of the kernel's routing cost", async () => {
	const props: Parameters<typeof HomeExecutionDetailView>[0] = {
		embedded: true,
		run: {
			id: RUN_ID,
			organizationId: "org",
			createdAt: "2026-10-23T12:00:00Z",
			status: "completed",
			conversationId: "conversation",
			delegatedTediId: "cfo",
			childRunId: "cfo:mcp:child",
			usage: {
				pricing: null,
				inputTokens: 10,
				outputTokens: 5,
				reasoningTokens: null,
				totalTokens: 15,
				costUsd: 0.0042,
			},
			settledCharge: { credits: 40, chargeCount: 3 },
			metadata: {},
		},
		trace: {
			version: "home-run-trace.v1",
			organizationId: "org",
			conversationId: "conversation",
			homeRunId: RUN_ID,
			traceBundleId: null,
			harnessVersionId: null,
			status: "completed",
			branches: [],
			wakeReceipts: [],
			synthesis: [],
			eventIds: { kernel: [], tedi: [], audit: [] },
			artifactIds: [],
			assembledAt: "2026-10-23T12:00:00Z",
			sources: [],
			health: {
				status: "healthy",
				findings: [],
				counts: { errors: 0, warnings: 0 },
			},
			latency: {
				parentElapsedMs: 100,
				maxWakeQueueMs: null,
				finalWakeToSynthesisMs: null,
			},
			complete: true,
			gaps: [],
			parentEventIds: [],
		},
		events: [],
	};
	act(() => root.render(<HomeExecutionDetailView {...props} />));
	await flush();
	const summary = host.querySelector('[aria-label="Response summary"]');
	expect(summary?.textContent).toContain(
		"4% of this month's credits, settled for the delegated run",
	);
	expect(summary?.textContent).not.toContain("Home only");
});
