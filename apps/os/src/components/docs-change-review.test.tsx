import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DocsChange } from "@tedix/api-contract/contracts/docs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { docsChangeDiffQueryOptions } from "@/lib/query-options/sites";
import { DocsChangeReview } from "./docs-change-review";

const { getPreviewLink, showError } = vi.hoisted(() => ({
	getPreviewLink: vi.fn(),
	showError: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: { docs: { getPreviewLink, getDiff: vi.fn() } },
}));
vi.mock("@/components/kumo/toast", () => ({ toast: { error: showError } }));

const change: DocsChange = {
	id: "change",
	siteId: "site",
	status: "validated",
	path: "docs/index.md",
	message: "Update the docs",
	baseRevision: "base",
	proposalBranch: "proposal",
	proposalRevision: "revision",
	contentSha256: "sha",
	previewBuildId: "build",
	committedRevision: null,
	proposedBy: { type: "user", id: "author", sessionId: null },
	committedBy: null,
	createdAt: "2026-12-18T00:00:00Z",
	updatedAt: "2026-12-18T00:00:00Z",
	committedAt: null,
};

it.each(["success", "failure"])(
	"opens the tab during the click and handles a delayed lookup %s",
	async (result) => {
		const lookup = Promise.withResolvers<{ previewUrl: string }>();
		const tab = {
			opener: window,
			document: document.implementation.createHTMLDocument(),
			location: { replace: vi.fn() },
			closed: false,
			close: vi.fn(),
		};
		const open = vi
			.spyOn(window, "open")
			.mockReturnValue(tab as unknown as Window);
		getPreviewLink.mockReset().mockReturnValue(lookup.promise);
		showError.mockClear();
		const client = new QueryClient();
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

		try {
			act(() =>
				root.render(
					<QueryClientProvider client={client}>
						<DocsChangeReview
							siteId={change.siteId}
							changes={[change]}
							canBuild={false}
							canCommit={false}
						/>
					</QueryClientProvider>,
				),
			);
			const button = Array.from(host.querySelectorAll("button")).find(
				(button) => button.textContent === "Open preview",
			)!;
			await act(async () => {
				button.click();
				expect(open).toHaveBeenCalledExactlyOnceWith("about:blank", "_blank");
				expect(tab.opener).toBeNull();
				expect(getPreviewLink).not.toHaveBeenCalled();
			});
			expect(getPreviewLink).toHaveBeenCalledExactlyOnceWith({
				buildId: "build",
			});
			expect(tab.location.replace).not.toHaveBeenCalled();

			const previewUrl = "https://preview.example.test/";
			await act(async () => {
				if (result === "success") {
					lookup.resolve({ previewUrl });
				} else {
					lookup.reject(new Error("Preview link unavailable"));
				}
			});
			if (result === "success") {
				expect(tab.location.replace).toHaveBeenCalledExactlyOnceWith(
					previewUrl,
				);
				expect(tab.close).not.toHaveBeenCalled();
			} else {
				expect(tab.location.replace).not.toHaveBeenCalled();
				expect(tab.close).toHaveBeenCalledOnce();
				expect(showError).toHaveBeenCalledExactlyOnceWith(
					"Preview link unavailable",
				);
			}
		} finally {
			act(() => root.unmount());
			client.clear();
			host.remove();
			open.mockRestore();
			vi.unstubAllGlobals();
		}
	},
);

it.each([2_000, 2_001, 50_000])(
	"opens a %i-line docs diff with at most 2,000 rows",
	async (lineCount) => {
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		const client = new QueryClient({
			defaultOptions: { queries: { staleTime: Infinity } },
		});
		client.setQueryData(docsChangeDiffQueryOptions(change.id).queryKey, {
			change,
			diff: `${Array.from({ length: lineCount }, (_, i) => `+Line ${i + 1}`).join("\n")}\n`,
		});
		const button = (label: string) =>
			[...host.querySelectorAll("button")].find((b) => b.textContent === label);

		try {
			await act(async () =>
				root.render(
					<QueryClientProvider client={client}>
						<DocsChangeReview
							siteId={change.siteId}
							changes={[change]}
							canBuild={false}
							canCommit={false}
						/>
					</QueryClientProvider>,
				),
			);
			await act(async () => button("Show diff")!.click());
			const diff = host.querySelector(
				'pre[aria-label="Proposed changes diff"]',
			);
			expect(diff?.childElementCount).toBe(2_000);
			expect(diff?.lastElementChild?.textContent).toBe("+Line 2000");

			if (lineCount === 2_000) {
				expect(host.querySelector("pre")?.id).toBeTruthy();
				expect(
					host.querySelector(`button[aria-controls="${diff?.id}"]`),
				).toBeNull();
				return;
			}
			const expand = button(
				lineCount === 50_000 ? "Show all 50,000 lines" : "Show all 2,001 lines",
			);
			expect(expand).toBeDefined();
			// The large fixture checks the initial cap; expand just past the cap
			// to exercise the toggle without mounting 50,000 rows in jsdom.
			if (lineCount === 50_000) return;

			await act(async () => expand!.click());
			expect(diff?.childElementCount).toBe(2_001);
			expect(diff?.lastElementChild?.textContent).toBe("+Line 2001");

			await act(async () => button("Show fewer lines")!.click());
			expect(diff?.childElementCount).toBe(2_000);
		} finally {
			await act(async () => root.unmount());
			client.clear();
			host.remove();
			vi.unstubAllGlobals();
		}
	},
);
