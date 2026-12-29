import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vite-plus/test";
import { MemoryProducerQuality } from "./memory-producer-quality";

const { list, score } = vi.hoisted(() => ({ list: vi.fn(), score: vi.fn() }));

vi.mock("@/lib/api", async (original) => {
	const actual = await original<typeof import("@/lib/api")>();
	return {
		...actual,
		osApi: new Proxy(actual.osApi, {
			get(target, key) {
				if (key === "tedis") return { list };
				if (key === "flywheelHealth") return { producerQuality: score };
				return Reflect.get(target, key);
			},
		}),
	};
});

it("distinguishes a pending and failed roster, then names the tedi scored after Retry", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	const pending = Promise.withResolvers();
	list.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({
		data: [
			{ id: "paused", name: "Paused", status: "paused" },
			{
				id: "active",
				name: "research",
				displayName: "Research tedi",
				status: "active",
			},
			{ id: "other", name: "Other tedi", status: "active" },
		],
	});
	score.mockResolvedValue({
		producers: [
			{
				producer: "research",
				status: "healthy",
				score: 1,
				factsLearned: 1,
				rates: { lifecycle: 1, retrieval: 1, feedback: 1, citation: 1 },
				gaps: [],
			},
		],
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	try {
		await act(async () => {
			root.render(
				<QueryClientProvider client={client}>
					<MemoryProducerQuality />
				</QueryClientProvider>,
			);
		});
		expect(
			host.querySelector('[role="status"][aria-label="Loading tedi list"]'),
		).not.toBeNull();
		expect(host.textContent).not.toContain("No active tedi");

		await act(async () => {
			pending.reject(new Error("Roster read failed"));
			await vi.advanceTimersByTimeAsync(10);
		});
		expect(host.textContent).toContain("Tedi list is unavailable");
		expect(host.textContent).not.toContain("No active tedi");
		expect(score).not.toHaveBeenCalled();

		const retry = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "Try again",
		);
		expect(retry).toBeDefined();
		await act(async () => {
			retry?.click();
			await vi.advanceTimersByTimeAsync(10);
		});
		await act(async () => {
			await vi.advanceTimersByTimeAsync(10);
		});
		expect(list).toHaveBeenCalledTimes(2);
		expect(score).toHaveBeenCalledWith(
			{ tediId: "active", windowDays: 14 },
			expect.anything(),
		);
		expect(host.querySelector("caption")?.textContent).toBe(
			"Where Research tedi learned facts in the last 14 days, and how useful they were",
		);
	} finally {
		act(() => root.unmount());
		client.clear();
		vi.useRealTimers();
		vi.unstubAllGlobals();
	}
});
