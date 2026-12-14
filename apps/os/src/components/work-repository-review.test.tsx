import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const mocks = vi.hoisted(() => ({
	read: vi.fn(),
	candidateMounts: 0,
	authority: { role: "owner", permissions: ["secrets:manage"] },
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: { authority: mocks.authority } }),
}));
vi.mock("@/lib/query-options/work", () => ({
	workRepositoryReviewQueryOptions: (input: unknown) => ({
		queryKey: ["repository-review-test", input],
		queryFn: () => mocks.read(input),
	}),
}));
vi.mock("@/components/repository-shared-candidate-editor", () => ({
	RepositorySharedCandidate: () => {
		const [id] = useState(() => ++mocks.candidateMounts);
		return <span data-candidate-instance={id} />;
	},
}));
vi.mock("@/components/work-attempt-repository-panel", () => ({
	WorkAttemptRepositoryPanel: ({ attemptId }: { attemptId: string }) => (
		<div data-active-snapshot={attemptId}>Pinned active snapshot</div>
	),
}));
import { WorkRepositoryReview } from "./work-repository-review";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot> | undefined;
let host: HTMLDivElement;
let client: QueryClient;
const work = "11111111-1111-4111-8111-111111111111",
	attemptId = "22222222-2222-4222-8222-222222222222",
	admission = "33333333-3333-4333-8333-333333333333";
const base = "a".repeat(40),
	head = "b".repeat(40);
function attempt(): {
	id: string;
	finishedAt: string;
	metadata: Record<string, unknown>;
} {
	return {
		id: attemptId,
		finishedAt: "2026-11-03T17:00:00.000Z",
		metadata: {
			repository: {
				version: 1,
				provider: "cloudflare_artifacts",
				status: "ready",
				mode: "fork",
				repositoryName: `work-11111111-${attemptId}`,
				repositoryId: "repo-1",
				remote: "https://example.test/repo.git",
				defaultBranch: "main",
				sourceRepositoryName: "source",
				sourceRef: "main",
				baseRevision: base,
				workItemId: work,
				workItemVersion: 1,
				admissionSpecRevision: "spec-1",
				admissionId: admission,
				attemptId,
				observedAt: "2026-11-03T16:00:00.000Z",
				reason: null,
			},
			repositoryLifecycle: {
				version: 1,
				headRevision: head,
				review: { status: "not_reviewed", evidenceRef: null, reviewedAt: null },
				merge: {
					status: "not_merged",
					canonicalLedger: null,
					repository: null,
					commitSha: null,
					mergedAt: null,
				},
				deployment: {
					status: "not_deployed",
					surface: null,
					revision: null,
					evidenceRef: null,
					observedAt: null,
				},
			},
		},
	};
}
async function mount(value = attempt()) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	await act(async () =>
		root!.render(
			<QueryClientProvider client={client}>
				<WorkRepositoryReview workItemId={work} attempt={value} />
			</QueryClientProvider>,
		),
	);
}
afterEach(async () => {
	if (root) await act(async () => root!.unmount());
	root = undefined;
	host?.remove();
	client?.clear();
	vi.clearAllMocks();
});
describe("retained repository result", () => {
	it("keeps the same candidate editor mounted when its Attempt settles", async () => {
		mocks.candidateMounts = 0;
		const value = attempt();
		value.finishedAt = "";
		await mount(value);
		const instance = host.querySelector("[data-candidate-instance]");
		value.finishedAt = "2026-11-03T17:00:00.000Z";
		await act(async () =>
			root!.render(
				<QueryClientProvider client={client}>
					<WorkRepositoryReview workItemId={work} attempt={value} />
				</QueryClientProvider>,
			),
		);
		expect(host.querySelector("[data-candidate-instance]")).toBe(instance);
		expect(mocks.candidateMounts).toBe(1);
	});
});
