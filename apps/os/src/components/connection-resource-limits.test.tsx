import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import type { ConnectionAllowedResources } from "@tedix/api-contract/schemas/connection-credentials";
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

async function mount({
	failRead = false,
	failSave = false,
	readReady = Promise.resolve(),
} = {}) {
	let allowedResources: ConnectionAllowedResources | null = null;
	mocks.get.mockImplementation(async () => {
		await readReady;
		if (failRead) throw new Error("Unavailable");
		return { allowedResources };
	});
	mocks.set.mockImplementation(async (input) => {
		if (failSave) throw new Error("This account no longer has access.");
		allowedResources = input.allowedResources;
		return { allowedResources };
	});
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
	});
	const row = {
		provider: { name: "GitHub", appId: "github" },
		accountLabel: "GitHub",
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

it("saves an empty list as deny-all and keeps the draft after a failed save", async () => {
	const view = await mount({ failSave: true });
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
	const view = await mount({ failRead: true });
	expect(view.host.querySelector('[role="switch"]')).toBeNull();
	expect(view.save()).toBeUndefined();
	expect(mocks.set).not.toHaveBeenCalled();
});

it("shows placeholders instead of the switch and its label until limits load", async () => {
	const { promise, resolve } = Promise.withResolvers<void>();
	const { host } = await mount({ readReady: promise });
	expect(
		host.querySelector('[role="status"]')?.getAttribute("aria-label"),
	).toBe("Loading resource limits");
	expect(host.querySelector('[role="switch"]')).toBeNull();
	expect(host.textContent).not.toContain(
		"All repositories this account can access",
	);

	resolve();
	await flush();
	expect(host.querySelector('[role="status"]')).toBeNull();
	expect(host.querySelector('[role="switch"]')).not.toBeNull();
	expect(host.textContent).toContain(
		"All repositories this account can access",
	);
});

it("links the repository textarea to its help text and validation message", async () => {
	const view = await mount();
	await view.click(view.host.querySelector('[role="switch"]')!);
	const area = view.host.querySelector("textarea")!;
	expect(area.getAttribute("aria-invalid")).toBe("false");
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
	expect(ids).toHaveLength(2);
	expect(ids.map((id) => document.getElementById(id)?.textContent)).toEqual([
		expect.stringContaining("One owner/repository per line"),
		"Enter repository names as owner/repository.",
	]);
});
