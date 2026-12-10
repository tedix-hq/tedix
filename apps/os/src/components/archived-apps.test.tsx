import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const api = vi.hoisted(() => ({
	listWorkspaces: vi.fn(),
	listGadgets: vi.fn(),
	deleteGadget: vi.fn(),
	restoreGadget: vi.fn(),
	toastError: vi.fn(),
	toastSuccess: vi.fn(),
}));

vi.mock("@/lib/api", () => ({
	osApi: {
		osWorkspaces: {
			workspaces: { list: api.listWorkspaces },
			gadgets: {
				list: api.listGadgets,
				delete: api.deleteGadget,
				restore: api.restoreGadget,
			},
		},
	},
}));
vi.mock("@/components/kumo/toast", () => ({
	toast: { success: api.toastSuccess, error: api.toastError },
}));

import { ArchivedApps } from "./archived-apps";

const WORKSPACE = { id: "ws-1", name: "Ops", status: "active" };
const app = (id: string, name: string) => ({ id, name });

const views: Array<() => Promise<void>> = [];

async function mount() {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<ArchivedApps />
			</QueryClientProvider>,
		);
	});
	views.push(async () => {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	});
	return host;
}

function byText(label: string) {
	const found = [...document.body.querySelectorAll("button")].find(
		(candidate) => candidate.textContent?.trim() === label,
	);
	if (!found) throw new Error(`button ${label} was not rendered`);
	return found;
}

async function click(element: Element) {
	await act(async () => {
		element.dispatchEvent(new MouseEvent("click", { bubbles: true }));
	});
}

async function settles(assertion: () => void) {
	await vi.waitFor(async () => {
		await act(async () => {
			await Promise.resolve();
		});
		assertion();
	});
}

beforeEach(() => {
	vi.resetAllMocks();
	api.listWorkspaces.mockResolvedValue({
		items: [WORKSPACE],
		truncated: false,
	});
});

afterEach(async () => {
	while (views.length > 0) await views.pop()?.();
});

describe("ArchivedApps", () => {
	it("removes a deleted app's row after confirming", async () => {
		api.listGadgets.mockResolvedValue({
			items: [app("a1", "Alpha"), app("a2", "Beta")],
			truncated: false,
		});
		api.deleteGadget.mockResolvedValue({ deleted: true });
		const host = await mount();
		await settles(() => expect(host.textContent).toContain("Alpha"));

		await click(
			document.querySelector('[aria-label="Delete Alpha permanently"]')!,
		);
		expect(api.deleteGadget).not.toHaveBeenCalled();
		await click(
			[...document.body.querySelectorAll("button")]
				.filter((b) => b.textContent?.trim() === "Delete permanently")
				.at(-1)!,
		);

		await settles(() => expect(host.textContent).not.toContain("Alpha"));
		expect(api.deleteGadget.mock.calls[0]![0]).toEqual({
			workspaceId: "ws-1",
			gadgetId: "a1",
		});
		expect(host.textContent).toContain("Beta");
	});

	it("shows a toast when the server refuses the delete", async () => {
		api.listGadgets.mockResolvedValue({
			items: [app("a1", "Alpha")],
			truncated: false,
		});
		api.deleteGadget.mockRejectedValue(new Error("Archive the app first"));
		const host = await mount();
		await settles(() => expect(host.textContent).toContain("Alpha"));

		await click(
			document.querySelector('[aria-label="Delete Alpha permanently"]')!,
		);
		await click(
			[...document.body.querySelectorAll("button")]
				.filter((b) => b.textContent?.trim() === "Delete permanently")
				.at(-1)!,
		);

		await settles(() =>
			expect(api.toastError).toHaveBeenCalledWith(
				"Could not delete app",
				expect.objectContaining({
					description: expect.stringContaining("Archive the app first"),
				}),
			),
		);
		expect(host.textContent).toContain("Alpha");
	});

	it("loads the next page with Load more", async () => {
		api.listGadgets.mockImplementation(async ({ offset }) =>
			offset
				? { items: [app("a201", "Second page")], truncated: false }
				: {
						items: [app("a1", "First page")],
						truncated: true,
						nextOffset: 200,
					},
		);
		const host = await mount();
		await settles(() => expect(host.textContent).toContain("First page"));

		await click(byText("Load more"));

		await settles(() => expect(host.textContent).toContain("Second page"));
		expect(api.listGadgets.mock.calls.at(-1)![0]).toMatchObject({
			workspaceId: "ws-1",
			status: "archived",
			offset: 200,
		});
		expect(host.textContent).toContain("First page");
		expect(document.body.textContent).not.toContain("Load more");
	});
});
