import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OutputArchiveConfirmationProvider } from "@/components/output-archive-confirmation";
import {
	activeOutputLibraryQueryOptions,
	archivedOutputLibraryQueryOptions,
} from "./query-options/workspaces";
import { useOutputLibraryMutations } from "./use-output-library-mutations";

const { archive, restore } = vi.hoisted(() => ({
	archive: vi.fn(),
	restore: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	createOsInspectionApi: vi.fn(),
	osApi: {
		osWorkspaces: {
			gadgets: {},
			resources: {},
			outputs: {
				archive,
				delete: vi.fn(),
				library: vi.fn(),
				rename: vi.fn(),
				restore,
			},
		},
	},
}));

it("lets someone cancel a refused archive or confirm it using the reported dependencies", async () => {
	const use = { key: "shares:active", label: "Has 1 active share link" };
	const refusal = {
		code: "CONFLICT",
		data: { code: "ROW_IN_USE", dependents: [use] },
	};
	const output = { id: "file", title: "Notes", workspaceId: null };
	archive
		.mockRejectedValueOnce(refusal)
		.mockRejectedValueOnce(refusal)
		.mockResolvedValueOnce({ output: { ...output, status: "archived" } });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient();

	function ArchiveControl() {
		const mutations = useOutputLibraryMutations(
			activeOutputLibraryQueryOptions(),
			archivedOutputLibraryQueryOptions(),
		);
		return (
			<button
				type="button"
				disabled={mutations.archive.isPending}
				onClick={() => mutations.archive.mutate(output)}
			>
				Archive
			</button>
		);
	}
	const dialog = () => document.querySelector('[role="dialog"]');
	const action = (name: string) =>
		[...(dialog()?.querySelectorAll("button") ?? [])].find(
			(button) => button.textContent === name,
		);
	try {
		act(() =>
			root.render(
				<QueryClientProvider client={client}>
					<OutputArchiveConfirmationProvider>
						<ArchiveControl />
					</OutputArchiveConfirmationProvider>
				</QueryClientProvider>,
			),
		);
		const trigger = host.querySelector("button")!;
		await act(async () => trigger.click());
		await vi.waitFor(() => expect(dialog()?.textContent).toContain(use.label));
		expect(dialog()?.textContent).not.toContain(use.key);
		await act(async () => action("Cancel")!.click());
		await vi.waitFor(() => expect(trigger.disabled).toBe(false));
		expect(archive.mock.calls).toEqual([[{ outputId: "file" }]]);

		await act(async () => trigger.click());
		await vi.waitFor(() => expect(action("Archive anyway")).toBeDefined());
		await act(async () => action("Archive anyway")!.click());
		await vi.waitFor(() => expect(trigger.disabled).toBe(false));
		expect(archive.mock.calls.slice(1)).toEqual([
			[{ outputId: "file" }],
			[{ outputId: "file", acknowledgeDependents: [use.key] }],
		]);
	} finally {
		act(() => root.unmount());
		host.remove();
		client.clear();
	}
});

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
