import { act } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const api = vi.hoisted(() => ({
	getDiff: vi.fn(),
	validateChange: vi.fn(),
	getPreviewLink: vi.fn(),
	commitChange: vi.fn(),
}));

vi.mock("@/lib/api", () => ({ osApi: { docs: api } }));
vi.mock("@/lib/os-query-options", () => ({
	docsSiteWorkspaceQueryOptions: (siteId: string) => ({
		queryKey: ["workspace", siteId],
	}),
	docsChangeDiffQueryOptions: (changeId: string) => ({
		queryKey: ["diff", changeId],
		queryFn: () => api.getDiff({ changeId }),
	}),
}));
vi.mock("@/components/kumo/toast", () => ({
	toast: { success: vi.fn(), error: vi.fn() },
}));

import type { DocsChange } from "@tedix/api-contract/contracts/docs";
import { DocsChangeReview } from "./docs-change-review";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const siteId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const actor = { type: "external_agent", id: "agent", sessionId: null } as const;
const change = (overrides: Partial<DocsChange>): DocsChange => ({
	id: "cccccccc-cccc-4ccc-8ccc-cccccccccccc",
	siteId,
	status: "proposed",
	path: "docs/public/start.md",
	message: "Clarify setup",
	baseRevision: "base",
	proposalBranch: "proposal/start",
	proposalRevision: "head",
	contentSha256: "sha",
	previewBuildId: null,
	committedRevision: null,
	proposedBy: actor,
	committedBy: null,
	createdAt: "2026-12-10T10:00:00Z",
	updatedAt: "2026-12-10T10:00:00Z",
	committedAt: null,
	...overrides,
});

const cleanups: Array<() => void> = [];
function render(
	changes: DocsChange[],
	access: { canBuild: boolean; canCommit: boolean },
) {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	act(() =>
		root.render(
			<QueryClientProvider client={client}>
				<DocsChangeReview siteId={siteId} changes={changes} {...access} />
			</QueryClientProvider>,
		),
	);
	cleanups.push(() => {
		act(() => root.unmount());
		host.remove();
	});
	return host;
}
function labels(host: HTMLElement) {
	return [...host.querySelectorAll("button")].map((b) => b.textContent?.trim());
}
async function click(host: HTMLElement, label: string) {
	const found = [...host.querySelectorAll("button")].find(
		(b) => b.textContent?.trim() === label,
	);
	if (!found) throw new Error(`Button missing: ${label}`);
	await act(async () => found.click());
}

beforeEach(() => {
	Object.values(api).forEach((mock) => mock.mockReset());
});
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});

describe("DocsChangeReview", () => {
	it("lets an admin read the diff and build a preview", async () => {
		api.getDiff.mockResolvedValue({
			change: change({}),
			diff: "@@ -1 +1 @@\n-old line\n+new line",
		});
		api.validateChange.mockResolvedValue({});
		const host = render([change({})], { canBuild: true, canCommit: true });
		expect(host.textContent).toContain("Clarify setup");
		expect(labels(host)).toContain("Build preview");
		expect(labels(host)).not.toContain("Commit");
		await click(host, "Show diff");
		await act(async () => {});
		expect(host.textContent).toContain("+new line");
		await click(host, "Build preview");
		expect(api.validateChange).toHaveBeenCalledWith({
			changeId: change({}).id,
		});
	});

	it("opens the preview and commits a validated change", async () => {
		const open = vi.spyOn(window, "open").mockReturnValue(null);
		api.getPreviewLink.mockResolvedValue({
			expiresAt: 1,
			previewUrl: "https://preview.example/p",
		});
		api.commitChange.mockResolvedValue({});
		const buildId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
		const host = render(
			[change({ status: "validated", previewBuildId: buildId })],
			{ canBuild: true, canCommit: true },
		);
		await click(host, "Open preview");
		expect(api.getPreviewLink).toHaveBeenCalledWith({ buildId });
		expect(open).toHaveBeenCalledWith(
			"https://preview.example/p",
			"_blank",
			"noopener,noreferrer",
		);
		await click(host, "Commit");
		expect(api.commitChange).toHaveBeenCalledWith({
			changeId: change({}).id,
		});
		open.mockRestore();
	});

	it("shows the diff but no Commit or Build preview to a non-admin", async () => {
		api.getDiff.mockResolvedValue({ change: change({}), diff: "+added" });
		const host = render(
			[
				change({ status: "proposed" }),
				change({
					id: "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee",
					status: "validated",
					previewBuildId: "dddddddd-dddd-4ddd-8ddd-dddddddddddd",
				}),
			],
			{ canBuild: false, canCommit: false },
		);
		expect(labels(host)).not.toContain("Commit");
		expect(labels(host)).not.toContain("Build preview");
		await click(host, "Show diff");
		await act(async () => {});
		expect(host.textContent).toContain("+added");
	});

	it("says when nothing is waiting for review", () => {
		const host = render([], { canBuild: true, canCommit: true });
		expect(host.textContent).toContain("No proposed changes");
	});
});
