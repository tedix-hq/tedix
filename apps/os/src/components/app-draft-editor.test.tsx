import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { AppCodeDraftEditor } from "./app-draft-editor";

const { open } = vi.hoisted(() => ({ open: vi.fn() }));
vi.mock("@/lib/api", () => ({ osApi: {} }));
vi.mock("@/lib/os-query-options", () => ({ osQueryKeys: {} }));
vi.mock("@/lib/query-options/workspace-apps", () => ({
	workspaceOpenQueryOptions: (workspaceId: string, gadgetId: string) => ({
		queryKey: ["open", workspaceId, gadgetId],
		queryFn: open,
	}),
}));
vi.mock("@/components/app-code-editor-lazy", () => ({
	AppCodeEditor: ({ readOnly }: { readOnly: boolean }) => (
		<textarea aria-label="App file" readOnly={readOnly} />
	),
}));

it.each(["build", "use"] as const)(
	"shows the access failure and opens the %s editor after retry",
	async (role) => {
		const access = Promise.withResolvers<{
			capability: { role: typeof role };
		}>();
		open
			.mockReset()
			.mockReturnValueOnce(access.promise)
			.mockResolvedValueOnce({ capability: { role } });
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
		try {
			act(() =>
				root.render(
					<QueryClientProvider client={client}>
						<AppCodeDraftEditor
							workspaceId="workspace"
							gadgetId="app"
							revisionId="revision"
							content={{
								manifest: { entry: "tedix:runtime/v1", capabilities: [] },
								files: { "client.js": "export {}" },
							}}
							selectedFile="client.js"
							onSaved={() => {}}
						/>
					</QueryClientProvider>,
				),
			);
			expect(host.querySelector('[role="status"]')).not.toBeNull();
			expect(host.querySelector("textarea")).toBeNull();

			await act(async () => {
				access.reject(new Error("Access service unavailable"));
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			await vi.waitFor(() => {
				expect(host.querySelector('[role="alert"]')).not.toBeNull();
			});
			const alert = host.querySelector('[role="alert"]');
			expect(alert?.textContent).toContain("Access service unavailable");
			expect(host.querySelector("textarea")).toBeNull();
			const retry = alert?.querySelector("button");
			expect(retry?.textContent).toBe("Try again");

			await act(async () => {
				retry?.click();
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			await vi.waitFor(() => {
				expect(host.querySelector("textarea")?.readOnly).toBe(role === "use");
			});
			expect(open).toHaveBeenCalledTimes(2);
			expect(host.querySelector('[role="alert"]')).toBeNull();
		} finally {
			act(() => root.unmount());
			host.remove();
			client.clear();
			vi.unstubAllGlobals();
		}
	},
);
