import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { DocsChange } from "@tedix/api-contract/contracts/docs";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { DocsChangeReview } from "./docs-change-review";

const { getPreviewLink, showError } = vi.hoisted(() => ({
	getPreviewLink: vi.fn(),
	showError: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ osApi: { docs: { getPreviewLink } } }));
vi.mock("@/lib/query-options/sites", () => ({
	docsChangeDiffQueryOptions: vi.fn(),
	docsSiteWorkspaceQueryOptions: vi.fn(),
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
