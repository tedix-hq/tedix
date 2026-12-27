import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";
import { WorkspaceVerificationPausedContext } from "@/lib/workspace-verification";

const mocks = vi.hoisted(() => ({
	readTree: vi.fn(),
	compareFile: vi.fn(),
	readAttemptRepository: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: { workItems: { readAttemptRepository: mocks.readAttemptRepository } },
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({
		data: { authority: { role: "owner", permissions: ["secrets:manage"] } },
	}),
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
	workRepositoryReviewQueryOptions: (input: {
		operation: string;
		path: string;
	}) => ({
		queryKey: ["repository-review-test", input],
		queryFn: () =>
			input.operation === "compare"
				? mocks.compareFile(input.path)
				: mocks.readTree(),
	}),
}));
vi.mock("@/components/repository-shared-candidate-editor", () => ({
	RepositorySharedCandidate: () => <span data-candidate-editor />,
}));
import { WorkRepositoryReview } from "./work-repository-review";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
let client: QueryClient;
const work = "11111111-1111-4111-8111-111111111111",
	attemptId = "22222222-2222-4222-8222-222222222222",
	admission = "33333333-3333-4333-8333-333333333333";
const base = "a".repeat(40),
	head = "b".repeat(40);
function attempt(finishedAt: string | null = "2026-11-03T17:00:00.000Z") {
	return {
		id: attemptId,
		finishedAt,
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
beforeEach(() => {
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
	mocks.readTree.mockResolvedValue({ entries: [] });
});

async function renderReview({
	attempt: value = attempt(),
	verificationPaused = false,
	...props
}: Partial<Omit<ComponentProps<typeof WorkRepositoryReview>, "workItemId">> & {
	verificationPaused?: boolean;
} = {}) {
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<WorkspaceVerificationPausedContext.Provider value={verificationPaused}>
					<WorkRepositoryReview workItemId={work} attempt={value} {...props} />
				</WorkspaceVerificationPausedContext.Provider>
			</QueryClientProvider>,
		),
	);
}
async function clickButton(label: string) {
	const button = await vi.waitFor(() => {
		const match = [...host.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === label,
		);
		expect(match, `Missing button: ${label}`).toBeDefined();
		return match!;
	});
	await act(async () => button.click());
}

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	client.clear();
	vi.resetAllMocks();
});
describe("retained repository result", () => {
	it("retries the failed repository and file comparison requests independently", async () => {
		mocks.readTree
			.mockRejectedValueOnce(new Error("Repository read failed"))
			.mockResolvedValueOnce({
				entries: [{ name: "README.md", type: "blob", change: "modified" }],
			});
		mocks.compareFile
			.mockRejectedValueOnce(new Error("Comparison read failed"))
			.mockResolvedValueOnce({
				base: null,
				head: { status: "text", text: "Updated README" },
			});
		await renderReview({ initialOpen: true });
		const records = host.querySelector('[aria-label="Run records"]');
		expect(records?.textContent).toContain("Review: Not reviewed");
		expect(records?.querySelector("time")).toBeNull();

		await vi.waitFor(() =>
			expect(host.textContent).toContain("Repository result unavailable"),
		);
		await clickButton("Try again");
		await clickButton("README.md · modified");

		await vi.waitFor(() =>
			expect(host.textContent).toContain("File comparison unavailable"),
		);
		await clickButton("Try again");
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Updated README"),
		);
		expect(mocks.compareFile).toHaveBeenLastCalledWith("README.md");
	});

	it("shows the active Attempt's base read error and retries the same file and revision", async () => {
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
		await renderReview({ attempt: attempt(null) });

		await clickButton("Repository");
		await clickButton("README.md");
		await clickButton("Compare to base");
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Base revision read unavailable."),
		);
		await clickButton("Details");
		expect(host.textContent).toContain("Base snapshot temporarily unavailable");
		await clickButton("Try again");
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Original README"),
		);
		expect(mocks.readAttemptRepository).toHaveBeenLastCalledWith({
			id: work,
			attemptId,
			operation: "file",
			ref: base,
			path: "README.md",
		});
	});

	it("shows a paused message without loading indicators when opening a file during verification pause", async () => {
		await renderReview({
			initialFilePath: "README.md",
			verificationPaused: true,
		});
		const review = host.querySelector('[aria-label="Repository result"]');
		expect(review?.querySelector('[role="status"]')?.textContent).toContain(
			"Workspace verification is paused.",
		);
		expect(review?.querySelector('[aria-busy="true"]')).toBeNull();
		expect(mocks.readTree).not.toHaveBeenCalled();
		expect(mocks.compareFile).not.toHaveBeenCalled();
	});

	it("formats review, push and deployment dates while retaining their exact instants", async () => {
		const value = attempt();
		const reviewedAt = "2026-11-03T17:30:00.000Z";
		const mergedAt = "2026-11-03T18:00:00.000Z";
		const observedAt = "2026-11-03T19:00:00.000Z";
		const repositoryLifecycle = {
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
		await renderReview({
			initialOpen: true,
			attempt: {
				...value,
				metadata: { ...value.metadata, repositoryLifecycle },
			},
		});
		const records = host.querySelector('[aria-label="Run records"]');
		expect(records?.textContent).toContain("Review: Approved");
		for (const timestamp of [reviewedAt, mergedAt, observedAt]) {
			const time = records?.querySelector(`time[datetime="${timestamp}"]`);
			expect(time?.textContent).toMatch(/.+/);
			expect(time?.textContent).not.toContain(timestamp);
		}
	});

	it("keeps the same candidate editor mounted when its Attempt settles", async () => {
		await renderReview({ attempt: attempt(null) });
		const editor = host.querySelector("[data-candidate-editor]");
		expect(editor).not.toBeNull();
		await renderReview();
		expect(host.querySelector("[data-candidate-editor]")).toBe(editor);
	});
});
