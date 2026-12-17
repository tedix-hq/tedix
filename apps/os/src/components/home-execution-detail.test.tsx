import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReadKernelToolResultInputSchema } from "@tedix/api-contract/schemas/kernel-runtime";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { input as ZodInput } from "zod";

const reads = vi.hoisted(() => ({
	run: vi.fn(),
	trace: vi.fn(),
	toolResult: vi.fn(),
}));
vi.mock("@/lib/query-options/home", () => ({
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
}));
vi.mock("@/lib/os-query-options", () => ({
	osQuery: {
		modelCatalog: {
			list: {
				queryOptions: () => ({
					queryKey: ["models"],
					queryFn: async () => ({ models: [] }),
				}),
			},
		},
		kernelRuntime: {
			readToolResult: {
				queryOptions: ({
					input,
				}: {
					input: ZodInput<typeof ReadKernelToolResultInputSchema>;
				}) => ({
					queryKey: ["tool result", input],
					queryFn: () => reads.toolResult(input),
				}),
			},
			readRunEvents: {
				queryOptions: () => ({
					queryKey: ["events"],
					queryFn: async () => ({ events: [] }),
				}),
			},
		},
	},
}));
vi.mock("@/lib/use-tedi-names", () => ({
	useTediNames: () => ({ cfo: "Finance agent" }),
}));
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
vi.mock("@/components/chat-tool-call-card", () => ({
	compactPreview: () => null,
}));
vi.mock("@/components/chat-cards", () => ({
	RunStatusChip: ({ status }: { status: string }) => <span>{status}</span>,
}));

import { HomeExecutionDetailView } from "./home-execution-detail";
import { HomeExecutionDetailPage } from "./home-execution-detail-page";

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

function detailProps(): Parameters<typeof HomeExecutionDetailView>[0] {
	return {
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
}

it.each(["run", "trace"] as const)(
	"offers one Retry button when the embedded Home execution %s read fails",
	async (failedRead) => {
		const { run, trace } = detailProps();
		reads.run.mockResolvedValue({ run });
		reads.trace.mockResolvedValue({ trace });
		reads[failedRead].mockRejectedValueOnce(new Error("Request failed"));
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		act(() =>
			root.render(
				<QueryClientProvider client={client}>
					<HomeExecutionDetailPage runId={RUN_ID} embedded />
				</QueryClientProvider>,
			),
		);
		await flush();

		const retries = Array.from(host.querySelectorAll("button")).filter(
			(button) => /^Retry\b/.test(button.textContent?.trim() ?? ""),
		);
		expect(retries).toHaveLength(1);
		act(() => retries[0]?.click());
		await flush();
		expect(reads[failedRead]).toHaveBeenCalledTimes(2);
		expect(host.textContent).not.toContain("is unavailable");
	},
);

it("keeps the delegated run title while its activity loads", async () => {
	const { run, trace } = detailProps();
	const activity = Promise.withResolvers<{ trace: typeof trace }>();
	reads.run.mockResolvedValue({ run });
	reads.trace.mockReturnValue(activity.promise);
	act(() =>
		root.render(
			<QueryClientProvider client={new QueryClient()}>
				<HomeExecutionDetailPage runId={RUN_ID} />
			</QueryClientProvider>,
		),
	);
	await flush();
	expect(
		host.querySelector('[aria-label="Loading activity record"]'),
	).not.toBeNull();
	expect(host.querySelector("h1")?.textContent).toBe("Run by Finance agent");

	activity.resolve({ trace });
	await flush();
	expect(
		host.querySelector('[aria-label="Loading activity record"]'),
	).toBeNull();
	expect(host.querySelector("h1")?.textContent).toBe("Run by Finance agent");
});

it("names the last writer only after the push service accepts the notification", async () => {
	const props = detailProps();
	function renderResult(result: string) {
		return (
			<HomeExecutionDetailView
				{...props}
				run={{
					...props.run,
					metadata: {
						pushRecipient: {
							notification: { result, recipientName: "Avery Smith" },
						},
					},
				}}
			/>
		);
	}
	act(() => root.render(renderResult("not_sent")));
	expect(host.textContent).not.toContain("Notified Avery Smith");
	act(() => root.render(renderResult("accepted")));
	expect(host.textContent).toContain("Notified Avery Smith");
	await flush();
});

it("shows the delegated run's settled cost instead of the kernel's routing cost", async () => {
	const props = detailProps();
	act(() => root.render(<HomeExecutionDetailView {...props} />));
	await flush();
	const summary = host.querySelector('[aria-label="Response summary"]');
	expect(summary?.textContent).toContain(
		"4% of this month's credits, charged for the agent run",
	);
	expect(summary?.textContent).not.toContain("Home only");
});

it("uses plain words in the Home run heading, missing agent run message and event list", async () => {
	const props = detailProps();
	act(() =>
		root.render(
			<HomeExecutionDetailView
				{...props}
				embedded={false}
				branchId="unknown"
				run={{
					...props.run,
					metadata: {
						kernelRoute: {
							routeKind: "answer_in_home",
							rationale:
								"Home could answer directly. [kernel guard: removed an undispatched delegation promise]",
						},
					},
				}}
				trace={{
					...props.trace,
					complete: false,
					gaps: ["branch_limit_exceeded"],
				}}
				events={[
					{
						id: "authority-check",
						kind: "delegation.authority.evaluated",
						createdAt: props.run.createdAt,
					},
				]}
			/>,
		),
	);
	await flush();

	const tabs = [...host.querySelectorAll<HTMLButtonElement>('[role="tab"]')];

	expect(host.querySelector("h1")?.textContent).toBe("Agent run");
	expect(host.textContent).toContain("Home cost");
	expect(host.textContent).toContain("Home could answer directly.");
	expect(host.textContent).not.toMatch(
		/\b(kernel|delegated|delegations?|execution)\b/i,
	);

	act(() => tabs.find((tab) => tab.textContent === "How it ran")?.click());
	expect(host.textContent).toContain("Agent run not found");
	expect(host.textContent).toContain(
		"Some work handed to other agents is missing here.",
	);
	expect(host.textContent).not.toMatch(
		/\b(kernel|delegated|delegations?|execution)\b/i,
	);

	act(() => tabs.find((tab) => tab.textContent === "Events (1)")?.click());
	expect(host.textContent).toContain("Checked what the agent can do");
	expect(host.textContent).not.toMatch(
		/\b(kernel|delegated|delegations?|execution)\b/i,
	);
});

it("shows the recorded model's display name, note and hover ID", async () => {
	const props = detailProps();
	act(() =>
		root.render(
			<HomeExecutionDetailView
				{...props}
				run={{ ...props.run, metadata: { modelRef: "azure-openai/sample" } }}
				model={{
					label: "Sample",
					modelId: "sample",
					presentation: {
						displayName: "Deep analysis",
						note: "For detailed research",
					},
				}}
			/>,
		),
	);
	await flush();
	const model = host.querySelector('dd[title="sample"]');
	expect(model?.textContent).toContain("Deep analysis");
	expect(model?.textContent).toContain("For detailed research");
});

it("opens a retained result, pages with the server offset, and finds exact text", async () => {
	const props = detailProps();
	const reference = {
		id: "22222222-2222-4222-8222-222222222222",
		sha256: "a".repeat(64),
		byteSize: 64_000,
		expiresAt: "2026-10-24T12:00:00Z",
	};
	const literal = "a[b]. 🧪";
	reads.toolResult
		.mockResolvedValueOnce({ content: "Opening page", nextOffset: 48_317 })
		.mockResolvedValueOnce({
			content: `Final page with ${literal}`,
			nextOffset: null,
		})
		.mockResolvedValueOnce({
			content: `${literal} found here`,
			matchOffset: 48_333,
			nextOffset: null,
		});
	const run = {
		...props.run,
		metadata: {
			kernelEvidence: { toolName: "save_record" },
			kernelToolResultReference: reference,
		},
	};
	act(() =>
		root.render(
			<QueryClientProvider client={new QueryClient()}>
				<HomeExecutionDetailView {...props} run={run} />
			</QueryClientProvider>,
		),
	);
	expect(reads.toolResult).not.toHaveBeenCalled();
	const button = (label: string) =>
		Array.from(host.querySelectorAll("button")).find(
			(element) => element.textContent?.trim() === label,
		)!;
	act(() => button("Open full result").click());
	await flush();
	expect(host.querySelector("pre")?.textContent).toBe("Opening page");
	act(() => button("Next page").click());
	await flush();
	expect(reads.toolResult).toHaveBeenLastCalledWith({
		conversationId: run.conversationId,
		resultId: reference.id,
		sha256: reference.sha256,
		mode: "page",
		offset: 48_317,
	});
	expect(host.querySelector("pre")?.textContent).toBe(
		`Final page with ${literal}`,
	);
	expect(button("Next page").disabled).toBe(true);

	const field = host.querySelector('input[aria-label="Search full result"]')!;
	act(() => {
		Object.getOwnPropertyDescriptor(
			HTMLInputElement.prototype,
			"value",
		)?.set?.call(field, literal);
		field.dispatchEvent(new Event("input", { bubbles: true }));
	});
	act(() => button("Search").click());
	await flush();
	expect(reads.toolResult).toHaveBeenLastCalledWith({
		conversationId: run.conversationId,
		resultId: reference.id,
		sha256: reference.sha256,
		mode: "search",
		offset: 0,
		query: literal,
	});
	expect(host.querySelector("mark")?.textContent).toBe(literal);
});
