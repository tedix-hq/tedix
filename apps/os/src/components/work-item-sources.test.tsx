import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { listWorkItemSources, attachWorkItemSource } = vi.hoisted(() => ({
	listWorkItemSources: vi.fn(),
	attachWorkItemSource: vi.fn(),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		workItems: { listWorkItemSources, attachWorkItemSource },
	},
}));

import { WorkItemSources } from "./work-item-sources";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

it("shows a retryable error when sources fail to load, and 'No sources yet.' only for an empty list", async () => {
	listWorkItemSources
		.mockRejectedValueOnce(new Error("Sources unavailable"))
		.mockResolvedValueOnce({ data: [], pagination: { hasMore: false } });
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkItemSources itemId="item-1" />
				</QueryClientProvider>,
			),
		);
		await vi.waitFor(() => {
			expect(host.querySelector('[role="alert"]')?.textContent).toContain(
				"Could not load sources",
			);
		});
		expect(host.textContent).not.toContain("No sources yet.");
		const retry = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Retry",
		);
		expect(retry).toBeDefined();
		await act(async () => retry?.click());

		await vi.waitFor(() => {
			expect(host.querySelector('[role="alert"]')).toBeNull();
			expect(host.textContent).toContain("No sources yet.");
		});
		expect(listWorkItemSources).toHaveBeenCalledTimes(2);
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("shows skeleton rows while pending and a plain provider label for a source with no title or URL", async () => {
	let resolve: (value: unknown) => void = () => {};
	listWorkItemSources.mockReturnValueOnce(
		new Promise((r) => {
			resolve = r;
		}),
	);
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkItemSources itemId="item-2" />
				</QueryClientProvider>,
			),
		);
		expect(
			host.querySelectorAll('[data-slot="skeleton"]').length,
		).toBeGreaterThan(0);
		expect(host.textContent).not.toContain("Loading sources");
		await act(async () =>
			resolve({
				data: [
					{
						id: "s1",
						provider: "github.com",
						externalId: "raw-external-id-123",
						externalUrl: null,
						title: null,
					},
				],
				pagination: { hasMore: false },
			}),
		);
		await vi.waitFor(() => {
			expect(host.textContent).toContain("github.com source");
		});
		expect(host.textContent).not.toContain("raw-external-id-123");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("clears the attachment confirmation when either source field is edited", async () => {
	listWorkItemSources.mockResolvedValue({
		data: [],
		pagination: { hasMore: false },
	});
	attachWorkItemSource.mockResolvedValue({});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	const client = new QueryClient();
	const type = (label: string, value: string) =>
		act(async () => {
			const input = host.querySelector<HTMLInputElement>(
				`input[aria-label="${label}"]`,
			)!;
			Object.getOwnPropertyDescriptor(
				HTMLInputElement.prototype,
				"value",
			)!.set!.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		});
	try {
		await act(async () =>
			root.render(
				<QueryClientProvider client={client}>
					<WorkItemSources itemId="item-3" />
				</QueryClientProvider>,
			),
		);
		await act(async () => host.querySelector("button")!.click());
		await type("Source URL", "https://example.com/first");
		const submit = host.querySelector<HTMLButtonElement>(
			'button[type="submit"]',
		)!;
		await act(async () => submit.click());
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Source attached."),
		);

		await type("Source URL", "https://example.com/next");
		expect(host.textContent).not.toContain("Source attached.");

		await act(async () => submit.click());
		await vi.waitFor(() =>
			expect(host.textContent).toContain("Source attached."),
		);

		await type("Source title (optional)", "Next source");
		expect(host.textContent).not.toContain("Source attached.");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
		listWorkItemSources.mockReset();
		attachWorkItemSource.mockReset();
	}
});
