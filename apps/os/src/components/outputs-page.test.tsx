import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { OsOutputLibraryItem } from "@tedix/api-contract/schemas/os-workspaces";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { OutputsPage } from "./outputs-page";

const { library, workspaces, apps } = vi.hoisted(() => ({
	library: vi.fn(),
	workspaces: vi.fn().mockResolvedValue({ items: [] }),
	apps: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		userProfile: { getMine: async () => ({ id: "me" }) },
		osWorkspaces: {
			outputs: { library, restore: vi.fn() },
			workspaces: { list: workspaces },
			gadgets: { list: apps },
		},
	},
}));
vi.mock("@tanstack/react-router", () => ({ useNavigate: vi.fn() }));
vi.mock("@/components/create-document-dialog", () => ({
	NewResourceMenu: () => <span>New resource</span>,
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
	useOsOperationalContext: () => ({
		data: { authority: { role: "viewer", permissions } },
	}),
}));
vi.mock("@/lib/use-output-library-mutations", () => ({
	useOutputLibraryMutations: () => ({
		archive: { isPending: false },
		rename: { isPending: false },
		remove: { isPending: false },
	}),
}));
vi.mock("@/components/workspace-app-cards", () => ({
	WorkspaceAppCard: ({ gadget }: { gadget: { name: string } }) => (
		<span>{gadget.name}</span>
	),
}));
vi.mock("@/components/output-card", () => ({
	OutputCard: ({ item }: { item: OsOutputLibraryItem }) => (
		<li>{item.output.title}</li>
	),
}));

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const permissions = ["os:read"];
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

it("drops a stale app after its workspace disappears and keeps other apps usable", async () => {
	library.mockResolvedValue({ items: [] });
	workspaces.mockResolvedValue({
		items: [
			{ id: "a", name: "One" },
			{ id: "b", name: "Two" },
		],
	});
	let missing = false;
	apps.mockImplementation(async ({ workspaceId, excludeOutputEditors }) => {
		if (missing && workspaceId === "a")
			throw Object.assign(new Error("Missing"), { code: "NOT_FOUND" });
		return {
			items: [
				{
					id: workspaceId,
					name: workspaceId === "a" ? "Old dashboard" : "Active dashboard",
				},
				...(!excludeOutputEditors
					? [{ id: "editor", name: "Doc · Untitled" }]
					: []),
			],
		};
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const wait = async (text: string) =>
		vi.waitFor(async () => {
			await act(async () => {
				await new Promise((r) => setTimeout(r, 0));
			});
			expect(host.textContent).toContain(text);
		});
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<OutputsPage />
				</QueryClientProvider>,
			);
		});
		await wait("Old dashboard");
		expect(host.textContent).not.toContain("Doc · Untitled");
		missing = true;
		await act(async () => {
			await client.invalidateQueries();
		});
		await wait("Try again");
		expect(host.textContent).toContain("Active dashboard");
		expect(host.textContent).not.toContain("Old dashboard");
		expect(host.textContent).not.toContain("Apps are unavailable");
		missing = false;
		act(() =>
			host
				.querySelector<HTMLButtonElement>('[data-slot="load-error"] button')!
				.click(),
		);
		await wait("Old dashboard");
	} finally {
		act(() => root.unmount());
		client.clear();
		workspaces.mockResolvedValue({ items: [] });
	}
});

it("only offers New once a viewer has an explicit author grant", async () => {
	const client = new QueryClient();
	const host = document.createElement("div");
	const root = createRoot(host);
	library.mockResolvedValue({ items: [], truncated: false });
	const render = () =>
		act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<OutputsPage />
				</QueryClientProvider>,
			),
		);
	try {
		await render();
		expect(host.textContent).not.toContain("New resource");
		permissions.push("os:author");
		await render();
		expect(host.textContent).toContain("New resource");
	} finally {
		permissions.splice(1);
		await act(async () => root.unmount());
		client.clear();
	}
});
