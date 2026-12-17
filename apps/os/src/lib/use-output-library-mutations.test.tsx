import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import {
	activeOutputLibraryQueryOptions,
	archivedOutputLibraryQueryOptions,
} from "./query-options/workspaces";
import { useOutputLibraryMutations } from "./use-output-library-mutations";

const restore = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", () => ({
	createOsInspectionApi: vi.fn(),
	osApi: {
		osWorkspaces: {
			gadgets: {},
			resources: {},
			outputs: {
				archive: vi.fn(),
				delete: vi.fn(),
				library: vi.fn(),
				rename: vi.fn(),
				restore,
			},
		},
	},
}));

it("sends one restore for two clicks before rerender and allows retry after failure", async () => {
	const request = Promise.withResolvers<{
		output: { id: string; title: string };
	}>();
	restore.mockReturnValueOnce(request.promise).mockResolvedValueOnce({
		output: { id: "file", title: "Notes" },
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	const client = new QueryClient();

	function RestoreControl() {
		const { restoreOutput, isRestoring } = useOutputLibraryMutations(
			activeOutputLibraryQueryOptions(),
			archivedOutputLibraryQueryOptions(),
		);
		return (
			<button
				type="button"
				disabled={isRestoring}
				onClick={() => restoreOutput("file")}
			>
				Restore
			</button>
		);
	}

	try {
		act(() => {
			root.render(
				<QueryClientProvider client={client}>
					<RestoreControl />
				</QueryClientProvider>,
			);
		});
		const button = host.querySelector("button")!;
		await act(async () => {
			button.click();
			expect(button.disabled).toBe(false);
			button.click();
		});
		expect(restore).toHaveBeenCalledTimes(1);
		await vi.waitFor(() => expect(button.disabled).toBe(true));

		await act(async () => request.reject(new Error("Restore failed")));
		await vi.waitFor(() => expect(button.disabled).toBe(false));
		await act(async () => button.click());
		expect(restore).toHaveBeenCalledTimes(2);
	} finally {
		act(() => root.unmount());
		client.clear();
	}
});
