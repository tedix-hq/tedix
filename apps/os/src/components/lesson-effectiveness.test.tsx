import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

const api = vi.hoisted(() => ({ getLessonEffectiveness: vi.fn() }));
vi.mock("@/lib/api", () => ({ osApi: { agentTurnTriage: api } }));

import { LessonEffectiveness } from "./lesson-effectiveness";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const arm = (sessions: number, corrections: number) => ({
	sessions,
	corrections,
	rate: sessions ? corrections / sessions : null,
});
const entry = (key: string, verdict: string) => ({
	topicKey: key,
	lessonId: null,
	shortId: null,
	subjects: [key],
	delivered: arm(30, 3),
	holdout: arm(5, 2),
	verdict,
});

const cleanups: Array<() => void> = [];
afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
});

describe("LessonEffectiveness", () => {
	it("shows each lesson's verdict as the API returns it", async () => {
		api.getLessonEffectiveness.mockResolvedValue({
			organizationId: "o",
			since: "2026-11-12",
			holdoutPercent: 10,
			overall: { delivered: arm(30, 3), holdout: arm(5, 2) },
			weeks: [],
			lessons: [
				entry("alpha", "helps"),
				entry("beta", "no_better"),
				entry("gamma", "insufficient"),
			],
			truncated: false,
		});
		const client = new QueryClient({
			defaultOptions: { queries: { retry: false } },
		});
		const container = document.createElement("div");
		document.body.appendChild(container);
		const root = createRoot(container);
		act(() => {
			root.render(
				<QueryClientProvider client={client}>
					<LessonEffectiveness />
				</QueryClientProvider>,
			);
		});
		cleanups.push(() => {
			act(() => root.unmount());
			container.remove();
		});
		await act(async () => {
			for (let i = 0; i < 5; i += 1)
				await new Promise((resolve) => setTimeout(resolve, 0));
		});
		expect(api.getLessonEffectiveness).toHaveBeenCalledWith(
			{ weeks: 4 },
			expect.anything(),
		);
		const verdicts = Object.fromEntries(
			[...container.querySelectorAll("li[data-verdict]")].map((li) => [
				li.getAttribute("data-verdict"),
				li.textContent,
			]),
		);
		expect(verdicts.helps).toContain("Helping");
		expect(verdicts.no_better).toContain("No better");
		expect(verdicts.insufficient).toContain("Not enough sessions yet");
	});
});
