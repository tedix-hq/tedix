import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { CreateOpenApiAppView } from "./create-openapi-app-view";

const { getTools, listApps, createOpenApiApp } = vi.hoisted(() => ({
	getTools: vi.fn(),
	listApps: vi.fn(),
	createOpenApiApp: vi.fn(async () => ({
		baseApp: { id: "example-app", name: "Example", slug: "example" },
		summary: "App created.",
	})),
}));
vi.mock("@/lib/api", () => ({
	osApi: {
		apps: {
			list: listApps,
		},
		appTools: { list: getTools },
		catalog: {
			createTenantOpenApiMcpApp: createOpenApiApp,
		},
	},
}));

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let client: QueryClient;

beforeEach(() => {
	vi.useFakeTimers();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	getTools
		.mockReset()
		.mockResolvedValue({ data: [], pagination: { total: 0 } });
	listApps.mockReset().mockResolvedValue({ data: [{ slug: "test-unified" }] });
	createOpenApiApp.mockClear();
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

async function fillForm() {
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
}

async function createApp() {
	await fillForm();
	await act(async () =>
		host.querySelector<HTMLButtonElement>('button[type="submit"]')!.click(),
	);
	await advance(1);
	await advance(1);
}

async function retryLoad() {
	const retry = [...host.querySelectorAll("button")].find(
		(button) => button.textContent === "Try again",
	);
	await act(async () => retry!.click());
	await advance(1);
}

it("retries the app list without submitting the form or losing its fields", async () => {
	listApps.mockRejectedValueOnce(new Error("Service unavailable"));
	await fillForm();

	const createButton = host.querySelector<HTMLButtonElement>(
		'button[type="submit"]',
	)!;
	expect(createButton.disabled).toBe(true);
	await retryLoad();

	expect(createOpenApiApp).not.toHaveBeenCalled();
	expect(createButton.disabled).toBe(false);
});

it("lets Retry load the imported tools and shows which ones are pending review", async () => {
	getTools.mockRejectedValueOnce(new Error("Read failed"));
	await createApp();

	await advance(9000);
	expect(getTools).toHaveBeenCalledTimes(1);
	getTools.mockResolvedValueOnce({
		data: [
			{ id: "example-tool", title: "Example tool", reviewState: "pending" },
		],
		pagination: { total: 1 },
	});
	await retryLoad();
	expect(host.querySelector('[aria-label="App tools"]')?.textContent).toBe(
		"Example tool — Pending review",
	);
	await advance(9000);
	expect(getTools).toHaveBeenCalledTimes(2);
});

it("shows the reason from a refused import", async () => {
	createOpenApiApp.mockRejectedValueOnce(
		new Error("The address did not return an OpenAPI description."),
	);
	await createApp();

	expect(host.textContent).toContain("App not created");
	expect(host.textContent).toContain(
		"The address did not return an OpenAPI description.",
	);
	expect(getTools).not.toHaveBeenCalled();
});
