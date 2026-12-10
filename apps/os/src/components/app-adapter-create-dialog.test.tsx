import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({ preflight: vi.fn(), create: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: { appAdapters: { preflight: api.preflight, create: api.create } },
}));
import { osQueryKeys } from "@/lib/os-query-options";
import {
	AdapterCreateDialog,
	parseAdapterConfig,
} from "./app-adapter-create-dialog";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;
const APP_ID = "11111111-1111-4111-8111-111111111111";
const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
	vi.clearAllMocks();
});

const verdict = (
	errors: Array<{ path: string; message: string }>,
	warnings: Array<{ path: string; message: string }> = [],
) => ({
	valid: errors.length === 0,
	errors,
	warnings,
	simulation: {
		operation: "create" as const,
		wouldPersist: errors.length === 0,
		requiresMcpRefresh: true as const,
		adapterType: "custom" as const,
		requiredBindings: [],
	},
});

async function mount(onOpenChange = vi.fn()) {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	const invalidate = vi.spyOn(client, "invalidateQueries");
	const container = document.createElement("div");
	document.body.appendChild(container);
	const root = createRoot(container);
	cleanups.push(() => {
		act(() => root.unmount());
		container.remove();
		client.clear();
	});
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<AdapterCreateDialog appId={APP_ID} open onOpenChange={onOpenChange} />
			</QueryClientProvider>,
		);
	});
	return { invalidate, onOpenChange };
}

function field(selector: string): HTMLInputElement | HTMLTextAreaElement {
	const el = document.body.querySelector<
		HTMLInputElement | HTMLTextAreaElement
	>(selector);
	if (!el) throw new Error(`${selector} not rendered`);
	return el;
}

async function type(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
	const proto =
		el instanceof HTMLTextAreaElement
			? HTMLTextAreaElement.prototype
			: HTMLInputElement.prototype;
	const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
	await act(async () => {
		setter?.call(el, value);
		el.dispatchEvent(new Event("input", { bubbles: true }));
	});
}

function button(label: string): HTMLButtonElement {
	const found = [...document.body.querySelectorAll("button")].find(
		(b) => b.textContent?.trim() === label,
	);
	if (!found) throw new Error(`${label} button not rendered`);
	return found;
}

async function click(el: HTMLElement) {
	await act(async () => el.click());
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 0));
	});
}

describe("parseAdapterConfig", () => {
	it("treats empty text as no config and rejects malformed JSON", () => {
		expect(parseAdapterConfig("  ")).toEqual({ ok: true, config: undefined });
		expect(parseAdapterConfig('{"a":1}')).toEqual({
			ok: true,
			config: { a: 1 },
		});
		expect(parseAdapterConfig("{")).toMatchObject({ ok: false });
	});
});

describe("AdapterCreateDialog", () => {
	it("saves only after a passing check and refreshes the adapter list", async () => {
		api.preflight.mockResolvedValue(verdict([]));
		api.create.mockResolvedValue({
			id: "a1",
			name: "orders",
			displayName: null,
		});
		const { invalidate, onOpenChange } = await mount();
		await type(field('input[id$="-name"]'), "orders");
		await type(
			field('textarea[id$="-config"]'),
			'{"baseUrl":"https://example.com"}',
		);
		expect(button("Save").disabled).toBe(true);

		await click(button("Check"));
		expect(api.preflight).toHaveBeenCalledWith({
			appId: APP_ID,
			adapterType: "custom",
			config: { baseUrl: "https://example.com" },
			operation: "create",
		});
		expect(button("Save").disabled).toBe(false);

		await click(button("Save"));
		expect(api.create).toHaveBeenCalledWith({
			appId: APP_ID,
			name: "orders",
			displayName: undefined,
			adapterType: "custom",
			config: { baseUrl: "https://example.com" },
		});
		expect(invalidate).toHaveBeenCalledWith({
			queryKey: osQueryKeys.appAdapters(),
		});
		expect(onOpenChange).toHaveBeenCalledWith(false);
	});

	it("blocks Save and shows the reason when the check fails", async () => {
		api.preflight.mockResolvedValue(
			verdict([{ path: "baseUrl", message: "Invalid URL" }]),
		);
		await mount();
		await type(field('input[id$="-name"]'), "orders");
		await type(field('textarea[id$="-config"]'), '{"baseUrl":"nope"}');
		await click(button("Check"));

		expect(document.body.textContent).toContain("baseUrl: Invalid URL");
		expect(button("Save").disabled).toBe(true);
		await click(button("Save"));
		expect(api.create).not.toHaveBeenCalled();
	});

	it("asks for a new check after the config changes", async () => {
		api.preflight.mockResolvedValue(verdict([]));
		await mount();
		await type(field('input[id$="-name"]'), "orders");
		await click(button("Check"));
		expect(button("Save").disabled).toBe(false);

		await type(field('textarea[id$="-config"]'), '{"cacheTtl":5}');
		expect(button("Save").disabled).toBe(true);
	});

	it("does not run a check on malformed JSON", async () => {
		await mount();
		await type(field('textarea[id$="-config"]'), "{");
		expect(button("Check").disabled).toBe(true);
		expect(document.body.textContent).toContain("not valid JSON");
	});
});
