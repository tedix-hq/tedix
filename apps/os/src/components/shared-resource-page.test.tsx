import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { CATALOG_SURFACE_ENTRY } from "@tedix/api-contract/schemas/os-catalog-surface";
import { canonicalizeOutputContent } from "@tedix/api-contract/utils/os-output-content";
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

const sheetReads = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn() }));

vi.mock("@/lib/api", () => ({
	osApi: {
		osShares: { reviews: { get: async () => ({ batch: null, feedback: [] }) } },
		osWorkspaces: {
			resources: { list: sheetReads.list },
			outputs: { get: sheetReads.get },
		},
	},
}));

vi.mock("@/components/widget-frame", () => ({
	WidgetFrame: (props: {
		appSlug: string;
		resourceUri: string;
		title: string;
	}) => (
		<div data-widget={`${props.appSlug}:${props.resourceUri}`}>
			{props.title}
		</div>
	),
}));

import { SharedResourcePage } from "./shared-resource-page";

const TOKEN = "a".repeat(43);
const SESSION = "b".repeat(43);

function payload() {
	return {
		organization: {
			name: "Example",
			logoUrl: "https://images.example.test/org.png",
		},
		share: {
			id: "share-1",
			resourceType: "gadget",
			role: "use",
			effectiveRole: "use",
			revisionMode: "living",
			note: "Review launch metrics",
			expiresAt: null,
			policyReason: null,
		},
		resource: {
			type: "gadget",
			gadget: {
				id: "gadget-1",
				workspaceId: "workspace-1",
				name: "Launch dashboard",
				description: "Interactive launch view",
			},
			revision: {
				id: "revision-1",
				revision: 3,
				manifest: { entry: "ui://widgets/mcp-app/tedix/r/launch.html" },
			},
			openPath: null,
		},
		sessionToken: SESSION,
	};
}

const cleanups: Array<() => void> = [];

async function renderPage() {
	window.history.replaceState(null, "", `/shared#token=${TOKEN}`);
	const container = document.createElement("div");
	document.body.append(container);
	const root = createRoot(container);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<SharedResourcePage />
			</QueryClientProvider>,
		);
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
	cleanups.push(() => {
		act(() => root.unmount());
		client.clear();
		container.remove();
	});
	return container;
}

beforeEach(() => {
	window.sessionStorage.clear();
	vi.stubGlobal("fetch", vi.fn());
});

afterEach(() => {
	while (cleanups.length > 0) cleanups.pop()?.();
	vi.useRealTimers();
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("SharedResourcePage", () => {
	it("uses the workspace dashboard controls and explains a missing sheet", async () => {
		await import("./catalog-surface-app");
		const original = payload();
		vi.mocked(fetch).mockResolvedValueOnce(
			Response.json({
				...original,
				share: { ...original.share, access: "organization" },
				resource: {
					...original.resource,
					revision: {
						...original.resource.revision,
						manifest: {
							entry: CATALOG_SURFACE_ENTRY,
							config: {
								version: 1,
								dataSources: { report: { slot: "report" } },
								root: "content",
								elements: {
									content: { type: "Stack", children: ["table", "reload"] },
									table: {
										type: "DataTable",
										caption: "Report",
										data: { $sheet: { source: "report", op: "rows" } },
										columns: [{ key: "name", label: "Name" }],
									},
									reload: {
										type: "Button",
										label: "Reload",
										action: { kind: "refresh" },
									},
								},
							},
						},
					},
				},
			}),
		);
		sheetReads.list
			.mockResolvedValueOnce({
				items: [
					{
						slot: "report",
						status: "active",
						providerId: "tedix",
						resourceType: "output",
						providerResourceId: "report-output",
					},
				],
			})
			.mockResolvedValue({ items: [] });
		sheetReads.get.mockResolvedValue({
			output: { status: "active" },
			currentRevision: {
				content: {
					kind: "sheet",
					columns: ["name"],
					rows: [["Live report row"]],
				},
			},
		});
		const page = await renderPage();
		await vi.waitFor(() =>
			expect(page.textContent).toContain("Live report row"),
		);
		const reload = Array.from(page.querySelectorAll("button")).find(
			(button) => button.textContent === "Reload",
		);
		expect(reload).toBeDefined();
		await act(async () => reload?.click());
		await vi.waitFor(() =>
			expect(page.textContent).toContain("A dashboard sheet is missing"),
		);
		expect(page.textContent).not.toContain("Live report row");
	});

	it.each([
		[
			canonicalizeOutputContent({ kind: "document", blocks: [] }),
			"Maya",
			"Shared by Maya",
			"You can read",
		],
		[
			canonicalizeOutputContent({
				kind: "presentation",
				slides: [{ title: "Brief", bullets: [] }],
			}),
			null,
			"Shared from Example",
			"View only",
		],
	] as const)(
		"shows the attribution on a public file (%s)",
		async (content, name, label, accessLabel) => {
			const original = payload();
			vi.mocked(fetch).mockResolvedValueOnce(
				Response.json({
					...original,
					share: {
						...original.share,
						resourceType: "output",
						access: "anyone_with_link",
						role: "viewer",
						effectiveRole: "viewer",
						sharedByName: name,
					},
					resource: {
						type: "output",
						output: { id: "file", title: "Public file" },
						revision: { id: "revision", revision: 1, content },
					},
				}),
			);
			const page = await renderPage();
			expect(page.querySelector("[data-shared-by]")?.textContent).toBe(label);
			expect(page.textContent).toContain(accessLabel);
		},
	);

	it("labels a client share as saved versions without promising updates", async () => {
		const original = payload();
		vi.mocked(fetch)
			.mockResolvedValueOnce(
				Response.json({
					...original,
					share: {
						...original.share,
						resourceType: "selection",
						access: "invited",
						role: "viewer",
						effectiveRole: "viewer",
						revisionMode: "pinned",
					},
					resource: {
						type: "workspace",
						workspace: { id: "selection-1", name: "Willow plan" },
						files: [],
						gadgets: [],
						hiddenFileCount: 0,
					},
				}),
			)
			.mockResolvedValue(Response.json({ responses: [], preview: false }));
		const page = await renderPage();
		expect(page.querySelector("header")?.textContent).toContain(
			"Saved versions",
		);
		expect(page.querySelector("header")?.textContent).not.toContain(
			"Updates appear here",
		);
	});

	it("redeems the fragment without retaining the token and removes the widget on revocation", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		vi.mocked(fetch)
			.mockResolvedValueOnce(Response.json(payload()))
			.mockResolvedValueOnce(new Response(null, { status: 404 }));
		const container = await renderPage();
		expect(window.location.hash).toBe("");
		expect(Object.values(window.sessionStorage).join()).not.toContain(TOKEN);
		expect(fetch).toHaveBeenCalledWith(
			"/api/os-shared/redeem",
			expect.objectContaining({ body: JSON.stringify({ token: TOKEN }) }),
		);
		expect(container.querySelector("[data-widget]")).not.toBeNull();

		await act(async () => {
			await vi.advanceTimersByTimeAsync(3000);
		});
		expect(container.querySelector("[data-widget]")).toBeNull();
		expect(container.querySelector('[role="alert"]')).not.toBeNull();
	});

	it("skips a pending refresh, keeps the share open on 503 and recovers on the next tick", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const failedRefresh = Promise.withResolvers<Response>();
		const updated = payload();
		updated.resource.gadget.name = "Updated dashboard";
		vi.mocked(fetch)
			.mockResolvedValueOnce(Response.json(payload()))
			.mockReturnValueOnce(failedRefresh.promise)
			.mockResolvedValueOnce(Response.json(updated));
		const container = await renderPage();

		await act(async () => {
			await vi.advanceTimersByTimeAsync(6000);
		});
		expect(fetch).toHaveBeenCalledTimes(2);

		await act(async () => {
			failedRefresh.resolve(new Response(null, { status: 503 }));
		});
		expect(container.querySelector("h1")?.textContent).toBe("Launch dashboard");
		await act(async () => {
			await vi.advanceTimersByTimeAsync(3000);
		});
		expect(container.querySelector("h1")?.textContent).toBe(
			"Updated dashboard",
		);
	});

	it("pauses refreshes while hidden and refreshes once on return", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
		vi.mocked(fetch).mockImplementation(async () => Response.json(payload()));
		await renderPage();

		await act(async () => {
			await vi.advanceTimersByTimeAsync(8999);
		});
		expect(fetch).toHaveBeenCalledTimes(1);

		await act(async () => {
			hidden.mockReturnValue(false);
			document.dispatchEvent(new Event("visibilitychange"));
			await vi.advanceTimersByTimeAsync(1);
		});
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(fetch).toHaveBeenLastCalledWith(
			"/api/os-shared/session",
			expect.objectContaining({
				body: JSON.stringify({ sessionToken: SESSION }),
			}),
		);

		cleanups.pop()?.();
		document.dispatchEvent(new Event("visibilitychange"));
		await vi.advanceTimersByTimeAsync(3000);
		expect(fetch).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("ignores a late response from the old share after a new fragment is opened", async () => {
		const old = Promise.withResolvers<Response>();
		vi.mocked(fetch)
			.mockReturnValueOnce(old.promise)
			.mockResolvedValueOnce(new Response(null, { status: 404 }));
		const container = await renderPage();
		expect(
			container.querySelector('[role="status"]')?.getAttribute("aria-label"),
		).toMatch(/\S/);

		await act(async () => {
			window.history.replaceState(null, "", `/shared#token=${"d".repeat(43)}`);
			window.dispatchEvent(new HashChangeEvent("hashchange"));
		});
		expect(container.querySelector('[role="alert"]')).not.toBeNull();
		await act(async () => {
			old.resolve(Response.json(payload()));
		});
		expect(container.querySelector("[data-widget]")).toBeNull();
	});
});
