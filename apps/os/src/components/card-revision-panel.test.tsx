import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import { CardRevisionPanel } from "./card-revision-panel";

const api = vi.hoisted(() => ({
	cardHistory: vi.fn(),
	regenerateCard: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@/lib/api")>();
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) =>
				key === "workInteractions" ? api : Reflect.get(target, key),
		}),
	};
});

const requestId = "11111111-1111-4111-8111-111111111111";
const emptyHistory = {
	revisions: [],
	styleRules: [],
	nextBeforeRevision: null,
	pending: null,
	stalled: null,
};

let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
let queryClient: QueryClient;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
	queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	api.cardHistory.mockResolvedValue(emptyHistory);
	api.regenerateCard.mockResolvedValue({});
});

afterEach(async () => {
	await act(async () => root.unmount());
	queryClient.clear();
	host.remove();
	vi.resetAllMocks();
	vi.unstubAllGlobals();
});

function render(version = 1, disabled = false) {
	return act(async () => {
		root.render(
			<QueryClientProvider client={queryClient}>
				<CardRevisionPanel
					target={{ requestId, version }}
					disabled={disabled}
				/>
			</QueryClientProvider>,
		);
	});
}

const alert = () => host.querySelector('[role="alert"]');
const button = (label: string) =>
	[...host.querySelectorAll("button")].find(
		(element) => element.textContent?.trim() === label,
	);
const click = (label: string) => act(async () => button(label)!.click());

it("retries a failed history read even when card writes are disabled", async () => {
	api.cardHistory.mockRejectedValueOnce(new TypeError("Failed to fetch"));
	await render(1, true);

	await vi.waitFor(() =>
		expect(alert()?.textContent).toContain(
			"Could not load the card's version history.",
		),
	);
	expect(alert()?.textContent).not.toContain("Failed to fetch");
	await click("Try again");
	await vi.waitFor(() => expect(alert()).toBeNull());
	expect(api.cardHistory).toHaveBeenCalledTimes(2);
	expect(api.regenerateCard).not.toHaveBeenCalled();
});

it("retries the submitted card action with its original version check", async () => {
	api.regenerateCard.mockRejectedValueOnce(new TypeError("Failed to fetch"));
	await render();
	await click("Regenerate");

	await vi.waitFor(() =>
		expect(alert()?.textContent).toContain(
			"Could not finish that card revision action.",
		),
	);
	await render(2, true);
	expect(button("Try again")?.disabled).toBe(true);
	await render(2);
	await click("Try again");
	await vi.waitFor(() => expect(alert()).toBeNull());
	expect(api.regenerateCard.mock.calls).toEqual([
		[{ requestId, expectedRequestVersion: 1 }],
		[{ requestId, expectedRequestVersion: 1 }],
	]);
});
