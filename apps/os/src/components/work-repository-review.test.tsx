import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import { absoluteTime } from "@/lib/time";
import { WorkspaceVerificationPausedContext } from "@/lib/workspace-verification";

const mocks = vi.hoisted(() => ({
	read: vi.fn(),
	readAttemptRepository: vi.fn(),
	candidateMounts: 0,
	authority: { role: "owner", permissions: ["secrets:manage"] },
}));
vi.mock("@/lib/api", () => ({
	osApi: { workItems: { readAttemptRepository: mocks.readAttemptRepository } },
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({ data: { authority: mocks.authority } }),
}));
vi.mock("@/lib/query-options/work", () => ({
	attemptRepositoryLogQueryOptions: (
		_id: string,
		_attemptId: string,
		ref?: string,
	) => ({
		queryKey: ["attempt-log-test", ref],
		queryFn: () => ({ operation: "log", resolvedRevision: head, commits: [] }),
	}),
	attemptRepositoryTreeQueryOptions: () => ({
		queryKey: ["attempt-tree-test"],
		queryFn: () => ({
			operation: "tree",
			exists: true,
			entries: [{ name: "README.md", path: "README.md", type: "blob" }],
		}),
	}),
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
async function mount(
	value = attempt(),
	{
		initialOpen = false,
		initialFilePath,
		verificationPaused = false,
	}: {
		initialOpen?: boolean;
		initialFilePath?: string;
		verificationPaused?: boolean;
	} = {},
) {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	await act(async () =>
		root!.render(
			<QueryClientProvider client={client}>
				<WorkspaceVerificationPausedContext.Provider value={verificationPaused}>
					<WorkRepositoryReview
						workItemId={work}
						attempt={value}
						initialOpen={initialOpen}
						initialFilePath={initialFilePath}
					/>
				</WorkspaceVerificationPausedContext.Provider>
			</QueryClientProvider>,
		),
	);
}
async function clickButton(label: string) {
	const button = [...host.querySelectorAll("button")].find(
		(button) => button.textContent?.trim() === label,
	);
	expect(button).toBeDefined();
	await act(async () => button!.click());
}

afterEach(async () => {
	if (root) await act(async () => root!.unmount());
	root = undefined;
	host?.remove();
	client?.clear();
	vi.clearAllMocks();
});
describe("retained repository result", () => {
	it("retries the failed repository and file comparison requests independently", async () => {
		mocks.read
			.mockRejectedValueOnce(new Error("Repository read failed"))
			.mockResolvedValueOnce({
				entries: [{ name: "README.md", type: "blob", change: "modified" }],
			})
			.mockRejectedValueOnce(new Error("Comparison read failed"))
			.mockResolvedValueOnce({
				base: null,
				head: { status: "text", text: "Updated README" },
			});
		await mount(attempt(), { initialOpen: true });

		await vi.waitFor(() => {
			expect(host.textContent).toContain("Repository result unavailable");
			expect(host.textContent).toContain("Repository read failed");
		});
		await clickButton("Retry");
		await vi.waitFor(() => expect(host.textContent).toContain("README.md"));
		await clickButton("README.md · modified");

		await vi.waitFor(() => {
			expect(host.textContent).toContain("File comparison unavailable");
			expect(host.textContent).toContain("Comparison read failed");
		});
		await clickButton("Retry");
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Updated README"),
		);
		expect(
			mocks.read.mock.calls.map(([input]) => [input.operation, input.path]),
		).toEqual([
			["tree", ""],
			["tree", ""],
			["compare", "README.md"],
			["compare", "README.md"],
		]);
	});

	it("shows the active Attempt's base read error and retries the same file and revision", async () => {
		const value = attempt();
		value.finishedAt = "";
		const file = {
			operation: "file",
			path: "README.md",
			exists: true,
			dataBase64: btoa("Updated README"),
		};
		mocks.readAttemptRepository
			.mockResolvedValueOnce(file)
			.mockRejectedValueOnce(new Error("Base snapshot temporarily unavailable"))
			.mockResolvedValueOnce({ ...file, dataBase64: btoa("Original README") });
		await mount(value);

		await clickButton("Repository");
		await vi.waitFor(() => expect(host.textContent).toContain("README.md"));
		await clickButton("README.md");
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Compare to base"),
		);
		await clickButton("Compare to base");
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Base revision read unavailable."),
		);
		await clickButton("Details");
		expect(host.textContent).toContain("Base snapshot temporarily unavailable");
		await clickButton("Retry");
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Original README"),
		);
		expect(mocks.readAttemptRepository).toHaveBeenCalledTimes(3);
		expect(mocks.readAttemptRepository).toHaveBeenNthCalledWith(3, {
			id: work,
			attemptId,
			operation: "file",
			ref: base,
			path: "README.md",
		});
	});

	it("shows a paused message without loading indicators when opening a file during verification pause", async () => {
		await mount(attempt(), {
			initialFilePath: "README.md",
			verificationPaused: true,
		});
		const review = host.querySelector('[aria-label="Repository result"]');
		expect(review?.textContent).toContain("Workspace verification is paused.");
		expect(review?.querySelector('[aria-busy="true"]')).toBeNull();
		expect(mocks.read).not.toHaveBeenCalled();
	});

	it("shows Not reviewed for a result without review evidence", async () => {
		mocks.read.mockResolvedValue({ entries: [] });
		await mount(attempt(), { initialOpen: true });
		const records = host.querySelector('[aria-label="Run records"]');
		expect(records?.textContent).toContain("Review: Not reviewed");
		expect(records?.querySelector("time")).toBeNull();
	});

	it("formats review, push and deployment dates while retaining their exact instants", async () => {
		const value = attempt();
		const reviewedAt = "2026-11-03T17:30:00.000Z";
		const mergedAt = "2026-11-03T18:00:00.000Z";
		const observedAt = "2026-11-03T19:00:00.000Z";
		value.metadata.repositoryLifecycle = {
			version: 1,
			headRevision: head,
			review: { status: "approved", reviewedAt, evidenceRef: "review" },
			merge: {
				status: "merged",
				canonicalLedger: "github_main",
				repository: "example/repo",
				commitSha: head,
				mergedAt,
			},
			deployment: {
				status: "deployed",
				surface: "OS",
				revision: head,
				evidenceRef: "deployment",
				observedAt,
			},
		};
		mocks.read.mockResolvedValue({ entries: [] });
		await mount(value, { initialOpen: true });
		const records = host.querySelector('[aria-label="Run records"]');
		expect(records?.textContent).toContain("Review: Approved");
		expect(records?.textContent).not.toMatch(/_|T\d\d:/);
		for (const timestamp of [reviewedAt, mergedAt, observedAt]) {
			expect(
				records?.querySelector(`time[datetime="${timestamp}"]`)?.textContent,
			).toBe(absoluteTime(timestamp));
		}
	});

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
					<WorkspaceVerificationPausedContext.Provider value={false}>
						<WorkRepositoryReview workItemId={work} attempt={value} />
					</WorkspaceVerificationPausedContext.Provider>
				</QueryClientProvider>,
			),
		);
		expect(host.querySelector("[data-candidate-instance]")).toBe(instance);
		expect(mocks.candidateMounts).toBe(1);
	});
});
