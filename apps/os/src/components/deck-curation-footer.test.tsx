import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vite-plus/test";
import { DeckCurationFooter } from "./deck-curation-footer";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const api = vi.hoisted(() => ({
	getDeckPipelineStatus: vi.fn(),
	removeDeckRule: vi.fn(),
}));

vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get: (target, key) =>
				key === "attention" ? api : Reflect.get(target, key),
		}),
	};
});

const roots: Array<{ unmount: () => void }> = [];
afterEach(() => {
	for (const root of roots.splice(0)) act(() => root.unmount());
	document.body.replaceChildren();
	api.getDeckPipelineStatus.mockReset();
	api.removeDeckRule.mockReset();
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
				<DeckCurationFooter />
			</QueryClientProvider>,
		);
	});
	await act(async () => {
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	return host;
}

const status = {
	lastCleanedAt: null,
	stale: true,
	staleAfterHours: 26,
	metrics: null,
	rules: [
		{ id: "rule-1", sentence: "Hide expired invoices" },
		{ id: "rule-2", sentence: "Hide duplicate reminders" },
	],
};

it("shows an inline error with Retry when the status query fails", async () => {
	api.getDeckPipelineStatus.mockRejectedValueOnce(new Error("offline"));
	api.getDeckPipelineStatus.mockResolvedValue(status);
	const host = await mount();
	expect(host.querySelector("[data-slot='load-error']")).not.toBeNull();
	const retry = [...host.querySelectorAll("button")].find((b) =>
		/retry|try again/i.test(b.textContent ?? ""),
	);
	expect(retry).toBeDefined();
	await act(async () => {
		retry?.click();
		await new Promise((resolve) => setTimeout(resolve, 10));
	});
	expect(host.querySelector("[role='alert']")?.textContent).toContain("26 h");
});

it("names each Remove button by its rule and asks before removing", async () => {
	api.getDeckPipelineStatus.mockResolvedValue(status);
	api.removeDeckRule.mockResolvedValue({ removed: true, rules: [] });
	const host = await mount();
	const labels = [...host.querySelectorAll("button[aria-label]")].map((b) =>
		b.getAttribute("aria-label"),
	);
	expect(labels).toEqual([
		"Remove rule: Hide expired invoices",
		"Remove rule: Hide duplicate reminders",
	]);
	await act(async () => {
		(host.querySelector("button[aria-label]") as HTMLButtonElement).click();
	});
	expect(api.removeDeckRule).not.toHaveBeenCalled();
	const confirm = [
		...document.querySelectorAll("[role='alertdialog'] button"),
	].find((b) => b.textContent === "Remove") as HTMLButtonElement | undefined;
	await act(async () => {
		confirm?.click();
	});
	expect(api.removeDeckRule).toHaveBeenCalledWith({ ruleId: "rule-1" });
});
