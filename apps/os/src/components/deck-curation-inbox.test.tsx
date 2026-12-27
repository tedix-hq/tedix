import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { DeckCurationInbox } from "./deck-curation-inbox";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const read = vi.hoisted(() => vi.fn());

vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) =>
				key === "attention"
					? { curationInbox: read }
					: Reflect.get(target, key),
		}),
	};
});

const grants = [
	{ enabled: true, recipientId: "user-1", gadgetId: "gadget-1" },
] as never;

const roots: Array<{ unmount: () => void }> = [];
afterEach(() => {
	for (const root of roots.splice(0)) act(() => root.unmount());
	document.body.replaceChildren();
	read.mockReset();
});

async function mount() {
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	roots.push(root);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	await act(async () => {
		root.render(
			<QueryClientProvider client={client}>
				<DeckCurationInbox recipientId="user-1" curators={grants} />
			</QueryClientProvider>,
		);
	});
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	return host;
}

it("shows a skeleton while the inbox loads", async () => {
	read.mockReturnValue(new Promise(() => {}));
	const host = await mount();
	expect(
		host.querySelector("[data-deck-curation-inbox-loading]"),
	).not.toBeNull();
});

it("shows an inline error with Retry when the read fails, and retries", async () => {
	read.mockRejectedValueOnce(new Error("boom"));
	const host = await mount();
	expect(host.querySelector("[data-deck-curation-inbox-error]")).not.toBeNull();
	read.mockResolvedValueOnce({ items: [], complete: true });
	const retry = [...host.querySelectorAll("button")].find(
		(button) => button.textContent === "Try again",
	);
	expect(retry).toBeDefined();
	await act(async () => {
		retry?.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	expect(read).toHaveBeenCalledTimes(2);
	expect(host.querySelector("[data-deck-curation-inbox-error]")).toBeNull();
	expect(host.querySelector("[data-deck-curation-inbox]")).not.toBeNull();
});
