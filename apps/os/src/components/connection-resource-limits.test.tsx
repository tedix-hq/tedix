import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { ConnectionInventoryRow } from "@tedix/api-contract/schemas/connection-inventory";

const mocks = vi.hoisted(() => ({ get: vi.fn(), set: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: {
		connections: {
			getAllowedResources: mocks.get,
			setAllowedResources: mocks.set,
			getConnectionsOverview: vi.fn(),
		},
	},
}));
import { ConnectionResourceLimitsEditor } from "./connection-resource-limits";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const cleanups: Array<() => Promise<void>> = [];
beforeEach(() => {
	vi.clearAllMocks();
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0)) await cleanup();
});
const flush = async () =>
	act(async () => {
		await new Promise((done) => setTimeout(done, 20));
	});

async function mount(provider = { name: "GitHub", appId: "github" }) {
	mocks.get.mockResolvedValue({ allowedResources: null });
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const row = {
		provider,
		accountLabel: provider.name,
	} as ConnectionInventoryRow;
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<ConnectionResourceLimitsEditor row={row} canManage />
			</QueryClientProvider>,
		),
	);
	await flush();
	cleanups.push(async () => {
		await act(async () => root.unmount());
		client.clear();
		host.remove();
	});
	const click = async (element: HTMLElement) => {
		await act(async () => element.click());
		await flush();
	};
	const save = () =>
		[...host.querySelectorAll("button")].find(
			(b) => b.textContent === "Save resource limits",
		)!;
	return { host, click, save };
}

it("waits for current limits, then submits deny-all and keeps the draft on failure", async () => {
	const read = Promise.withResolvers<{ allowedResources: null }>();
	mocks.get.mockReturnValueOnce(read.promise);
	mocks.set.mockRejectedValueOnce(
		new Error("This account no longer has access."),
	);
	const view = await mount();
	expect(view.host.querySelector('[role="status"]')).not.toBeNull();
	expect(view.host.querySelector('[role="switch"]')).toBeNull();
	expect(view.host.textContent).not.toMatch(/all repositories/i);

	read.resolve({ allowedResources: null });
	await flush();
	expect(view.host.querySelector('[role="status"]')).toBeNull();
	await view.click(view.host.querySelector('[role="switch"]')!);
	await view.click(view.save());
	expect(mocks.set.mock.calls[0]![0].allowedResources).toEqual([]);
	expect(view.host.querySelector('[role="alert"]')?.textContent).toContain(
		"This account no longer has access.",
	);
	expect(
		view.host.querySelector('[role="switch"]')?.getAttribute("aria-checked"),
	).toBe("true");
});

it("keeps settings read-only when the current limits cannot be read", async () => {
	mocks.get.mockRejectedValueOnce(new Error("Unavailable"));
	const view = await mount();
	expect(view.host.querySelector('[role="switch"]')).toBeNull();
	expect(view.save()).toBeUndefined();
	expect(mocks.set).not.toHaveBeenCalled();
});

it("links the repository textarea to its help text and validation message", async () => {
	const view = await mount();
	await view.click(view.host.querySelector('[role="switch"]')!);
	const area = view.host.querySelector("textarea")!;
	expect(area.getAttribute("aria-invalid")).toBe("false");
	const helpId = area.getAttribute("aria-describedby")!;
	expect(document.getElementById(helpId)?.textContent).toMatch(
		/owner\/repository/i,
	);
	await act(async () => {
		const setValue = Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!;
		setValue.call(area, "not a repo");
		area.dispatchEvent(new Event("input", { bubbles: true }));
	});
	const invalid = view.host.querySelector("textarea")!;
	expect(invalid.getAttribute("aria-invalid")).toBe("true");
	const ids = invalid.getAttribute("aria-describedby")!.split(" ");
	expect(ids).toContain(helpId);
	expect(ids).toContain(view.host.querySelector('[role="alert"]')?.id);
});

it("stores case-sensitive task list IDs under the Tasks resource type", async () => {
	const view = await mount({ name: "Google Tasks", appId: "google-tasks" });
	await view.click(view.host.querySelector('[role="switch"]')!);
	const area = view.host.querySelector("textarea")!;
	await act(async () => {
		Object.getOwnPropertyDescriptor(
			HTMLTextAreaElement.prototype,
			"value",
		)!.set!.call(area, "AbC_1");
		area.dispatchEvent(new Event("input", { bubbles: true }));
	});
	await view.click(view.save());
	expect(mocks.set.mock.calls[0]![0]).toMatchObject({
		providerId: "google-tasks",
		allowedResources: [
			{ resourceType: "google_task_list", resourceId: "AbC_1" },
		],
	});
});
