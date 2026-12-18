import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { CreateOpenApiAppView } from "./create-openapi-app-view";

const { getTools } = vi.hoisted(() => ({ getTools: vi.fn() }));
vi.mock("@/lib/api", () => ({
	osApi: {
		apps: {
			list: async () => ({ data: [{ slug: "test-unified" }] }),
			getBySlugWithTools: getTools,
		},
		catalog: {
			createTenantOpenApiMcpApp: async () => ({
				baseApp: { name: "Example", slug: "example" },
				summary: "App created.",
			}),
		},
	},
}));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	getTools.mockReset().mockResolvedValue({ tools: [] });
	host = document.body.appendChild(document.createElement("div"));
	root = createRoot(host);
	client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
});

afterEach(async () => {
	await act(async () => root.unmount());
	client.clear();
	host.remove();
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

async function createApp() {
	await act(async () =>
		root.render(
			<QueryClientProvider client={client}>
				<CreateOpenApiAppView onClose={vi.fn()} />
			</QueryClientProvider>,
		),
	);
	await advance(1);

	const setValue = Object.getOwnPropertyDescriptor(
		HTMLInputElement.prototype,
		"value",
	)!.set!;
	await act(async () => {
		for (const [id, value] of [
			["openapi-app-name", "Example"],
			["openapi-spec-url", "https://example.com/openapi.json"],
		]) {
			const input = host.querySelector(`#${id}`)!;
			setValue.call(input, value);
			input.dispatchEvent(new Event("input", { bubbles: true }));
		}
	});
	await act(async () =>
		host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
	);
	await advance(1);
	await advance(1);
}

it("stops checking after two minutes and replaces the waiting message", async () => {
	await createApp();
	expect(host.textContent).toContain("Reading the spec to build tools");

	await advance(119_000);
	expect(host.textContent).toContain("Reading the spec to build tools");
	expect(getTools.mock.calls.length).toBeGreaterThan(1);

	await advance(1000);
	expect(host.textContent).toContain("No tools were found.");
	expect(host.textContent).not.toContain("Reading the spec");
	const reads = getTools.mock.calls.length;
	await advance(60_000);
	expect(getTools).toHaveBeenCalledTimes(reads);
});

it("stops checking on a load error and lets Retry recover the tool list", async () => {
	getTools.mockRejectedValueOnce(new Error("Read failed"));
	await createApp();
	expect(host.textContent).toContain("App tools could not be loaded");

	await advance(9000);
	expect(getTools).toHaveBeenCalledTimes(1);
	getTools.mockResolvedValueOnce({
		tools: [{ id: "example-tool", title: "Example tool" }],
	});
	const retry = [...host.querySelectorAll("button")].find(
		(button) => button.textContent === "Retry",
	);
	expect(retry).toBeDefined();
	await act(async () => retry!.click());
	await advance(1);
	expect(host.textContent).not.toContain("App tools could not be loaded");
	expect(host.querySelector('[aria-label="App tools"]')?.textContent).toBe(
		"Example tool",
	);
	await advance(9000);
	expect(getTools).toHaveBeenCalledTimes(2);
});
