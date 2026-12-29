import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";

const { listWorkItemSources, attachWorkItemSource, getWorkspace, getOutput } =
	vi.hoisted(() => ({
		listWorkItemSources: vi.fn(),
		attachWorkItemSource: vi.fn(),
		getWorkspace: vi.fn(),
		getOutput: vi.fn(),
	}));
vi.mock("@/lib/api", () => ({
	osApi: {
		workItems: { listWorkItemSources, attachWorkItemSource },
		osWorkspaces: {
			workspaces: { get: getWorkspace },
			outputs: { get: getOutput },
		},
	},
}));

import { osQueryKeys } from "@/lib/os-query-options";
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
			expect(host.querySelector('[role="alert"]')).not.toBeNull();
		});
		expect(host.textContent).not.toContain("No sources yet.");
		const retry = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Try again",
		);
		expect(retry).toBeDefined();
		await act(async () => retry?.click());

		await vi.waitFor(() => {
			expect(host.querySelector('[role="alert"]')).toBeNull();
			expect(host.textContent).toContain("No sources yet.");
		});
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

it("identifies an untitled, URL-less source by provider without exposing its external ID", async () => {
	listWorkItemSources.mockResolvedValueOnce({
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
	});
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
		await vi.waitFor(() => {
			expect(host.textContent).toContain("github.com");
		});
		expect(host.textContent).not.toContain("raw-external-id-123");
	} finally {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	}
});

const workspaceId = "96c21f10-2186-4266-8f8f-3b938589bf9d";
const outputId = "d84b8824-2e37-4ad8-8430-72844de76408";

it.each([
	{
		path: `/workspace/${workspaceId}`,
		read: getWorkspace,
		input: { workspaceId },
		key: osQueryKeys.workspaces,
		code: "NOT_FOUND",
	},
	{
		path: `/workspace/${workspaceId}?workpiece=output%3A${outputId}&pane=workpiece`,
		read: getOutput,
		input: { workspaceId, outputId },
		key: osQueryKeys.outputs,
		code: "NOT_FOUND",
	},
	{
		path: `/outputs/${outputId}?view=read`,
		read: getOutput,
		input: { outputId },
		key: osQueryKeys.outputs,
		code: "FORBIDDEN",
	},
	{
		path: `/outputs/${outputId}`,
		read: getOutput,
		input: { outputId },
		key: osQueryKeys.outputs,
		code: "NOT_FOUND",
		automatic: true,
	},
])(
	"keeps $path in history without a link or title when the source becomes unavailable",
	async ({ path, read, input, key, code, automatic }) => {
		const href = new URL(path, window.location.origin).href;
		const externalHref = new URL(path, "https://example.com").href;
		listWorkItemSources.mockResolvedValueOnce({
			data: [
				...(automatic
					? [
							{
								id: "checklist",
								provider: "tedix-output",
								externalId: outputId,
								externalUrl: path,
								title: null,
							},
						]
					: []),
				{ id: "internal", externalUrl: href, title: "Pasted link" },
				{ id: "external", externalUrl: externalHref, title: "External source" },
			],
			pagination: { hasMore: false },
		});
		read.mockResolvedValueOnce({ output: { title: "Launch plan" } });
		const host = document.createElement("div");
		document.body.append(host);
		const root = createRoot(host);
		const client = new QueryClient();
		try {
			await act(async () =>
				root.render(
					<QueryClientProvider client={client}>
						<WorkItemSources itemId="completed-task" />
					</QueryClientProvider>,
				),
			);
			const links = () => [...host.querySelectorAll<HTMLAnchorElement>("li a")];
			await vi.waitFor(() =>
				expect(links().map((link) => link.href)).toEqual([href, externalHref]),
			);
			expect(links()[0]?.textContent).toBe(
				automatic ? "Launch plan" : "Pasted link",
			);
			expect(read.mock.calls.map(([request]) => request)).toEqual([input]);

			read.mockRejectedValueOnce({
				code,
				message: "private workspace details",
			});
			await act(async () => client.invalidateQueries({ queryKey: key() }));
			await vi.waitFor(() => {
				expect(
					[...host.querySelectorAll("li")].map((row) => row.textContent),
				).toEqual(["Source unavailable", "External source"]);
			});
			expect(links().map((link) => link.href)).toEqual([externalHref]);
			expect(host.textContent).not.toContain("private workspace details");
			expect(attachWorkItemSource).not.toHaveBeenCalled();
		} finally {
			await act(async () => root.unmount());
			client.clear();
			host.remove();
			read.mockReset();
		}
	},
);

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
