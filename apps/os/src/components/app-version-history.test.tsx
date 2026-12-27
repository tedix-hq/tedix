import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { AppVersionHistoryDialog } from "./app-version-history";

const revisions = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({
	osApi: { osAppRuntime: { revisions } },
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("loads the versions in the same dialog after retrying a failed read", async () => {
	revisions.mockRejectedValueOnce(new Error("The connection was interrupted."));
	revisions.mockResolvedValueOnce({
		revisions: [
			{
				id: "revision-2",
				revision: 2,
				createdByKind: "user",
				createdAt: "2026-11-17T10:00:00.000Z",
			},
		],
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		act(() =>
			root.render(
				<QueryClientProvider client={client}>
					<AppVersionHistoryDialog
						workspaceId="workspace-1"
						gadgetId="gadget-1"
						title="Plan"
						onClose={() => {}}
					/>
				</QueryClientProvider>,
			),
		);
		const dialog = document.querySelector('[role="dialog"]')!;
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(dialog.querySelector('[role="alert"]')?.textContent).toContain(
				"The connection was interrupted.",
			);
		});
		const retry = [...dialog.querySelectorAll("button")].find(
			(button) => button.textContent?.trim() === "Try again",
		);
		expect(retry).toBeDefined();
		await act(async () => retry!.click());
		await vi.waitFor(async () => {
			await act(async () => {});
			expect(
				dialog.querySelector('[aria-label="Versions"]')?.textContent,
			).toContain("Version 2");
		});
		expect(revisions).toHaveBeenCalledTimes(2);
		expect(dialog.querySelector('[role="alert"]')).toBeNull();
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});
