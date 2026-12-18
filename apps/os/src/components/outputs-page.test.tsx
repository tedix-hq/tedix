import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OutputsPage } from "./outputs-page";

const library = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", () => ({
	osApi: { osWorkspaces: { outputs: { library } } },
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: vi.fn() }));
vi.mock("@/components/create-document-dialog", () => ({
	NewResourceMenu: () => null,
}));
vi.mock("@/components/output-dialogs", () => ({
	DeleteOutputDialog: () => null,
	RenameDialog: () => null,
}));
vi.mock("@/components/share-controls", () => ({ ShareDialog: () => null }));
vi.mock("@/components/outputs-webmcp-tools", () => ({
	useOutputsWebMcpTools: vi.fn(),
}));
vi.mock("@/lib/use-os-preferences", () => ({
	useOsOperationalContext: () => ({}),
}));
vi.mock("@/lib/use-library-apps", () => ({
	useLibraryApps: () => ({ items: [], pending: false }),
}));
vi.mock("@/lib/use-output-library-mutations", () => ({
	useOutputLibraryMutations: () => ({
		rename: { isPending: false },
		remove: { isPending: false },
	}),
}));
vi.mock("@/components/output-card", () => ({
	OutputCard: ({ item }: { item: OsOutputLibraryItem }) => (
		<li>{item.output.title}</li>
	),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

function file(id: string, title: string) {
	return {
		output: {
			id,
			title,
			kind: "document",
			status: "active",
			workspaceId: null,
		},
		workspace: null,
		scope: "mine",
		preview: { kind: "metadata" },
	};
}

it("finds a file outside the initial 200 and restores the recent list when search is cleared", async () => {
	const recentFiles = Array.from({ length: 200 }, (_, index) =>
		file(`recent-${index}`, `Recent file ${index}`),
	);
	const olderFile = file("older", "Last year's budget");
	library.mockImplementation(({ search }: { search?: string }) => {
		const matches = [...recentFiles, olderFile].filter(
			(item) => !search || item.output.title.includes(search),
		);
		return { items: matches.slice(0, 200), truncated: matches.length > 200 };
	});

	const host = document.createElement("div");
	const root = createRoot(host);
	const client = new QueryClient();
	const waitFor = async (assertion: () => void) =>
		vi.waitFor(async () => {
			await act(async () => {
				await new Promise((resolve) => setTimeout(resolve, 0));
			});
			assertion();
		});
	const searchFor = (value: string) => {
		const input = host.querySelector<HTMLInputElement>(
			"input[aria-label='Search files']",
		)!;
		act(() => {
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)?.set?.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	};

	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OutputsPage />
				</QueryClientProvider>,
			);
		});
		await waitFor(() => expect(host.textContent).toContain("Recent file 0"));
		expect(host.textContent).not.toContain(olderFile.output.title);

		searchFor("Last year");
		searchFor(`  ${olderFile.output.title}  `);
		expect(library).toHaveBeenCalledTimes(1);
		expect(host.textContent).not.toContain("No matching files");
		await waitFor(() =>
			expect(host.textContent).toContain(olderFile.output.title),
		);
		expect(library.mock.calls.map(([input]) => input)).toEqual([
			{ status: "active", limit: 200 },
			{ status: "active", limit: 200, search: olderFile.output.title },
		]);

		searchFor("");
		expect(host.textContent).toContain("Recent file 0");
		expect(host.textContent).not.toContain(olderFile.output.title);
	} finally {
		act(() => root.unmount());
		client.clear();
	}
});
