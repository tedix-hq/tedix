import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
	afterEach,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vite-plus/test";

const harness = vi.hoisted(() => ({
	balance: vi.fn(),
}));

vi.mock("@/lib/query-options/skills", () => ({
	skillPortfolioBalanceQueryOptions: () => ({
		queryKey: ["balance"],
		queryFn: () => harness.balance(),
	}),
}));

import { SkillPortfolioBalance } from "./skill-portfolio-balance";

(
	globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});

afterEach(() => {
	act(() => root.unmount());
	container.remove();
});

const settle = () =>
	act(async () => {
		for (let tick = 0; tick < 6; tick += 1)
			await new Promise((resolve) => setTimeout(resolve, 0));
	});

const render = () => {
	const client = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	act(() =>
		root.render(
			<QueryClientProvider client={client}>
				<SkillPortfolioBalance />
			</QueryClientProvider>,
		),
	);
};

describe("SkillPortfolioBalance", () => {
	it("shows a skeleton while loading", () => {
		harness.balance.mockReturnValue(new Promise(() => {}));
		render();
		expect(
			container.querySelector('[aria-label="Loading skill balance"]'),
		).not.toBeNull();
	});

	it("says it could not load and retries the read", async () => {
		harness.balance.mockRejectedValueOnce(new Error("boom"));
		render();
		await settle();
		expect(container.textContent).toContain(
			"Skill balance could not be loaded",
		);

		harness.balance.mockResolvedValueOnce({
			totalSkills: 2,
			stagnation: false,
			healthyEnvelope: { record: 0.5, differentiation: 0.3, innovation: 0.2 },
			layers: {
				record: { share: 0.5, count: 1, deviation: 0 },
				differentiation: { share: 0.5, count: 1, deviation: 0.2 },
				innovation: { share: 0, count: 0, deviation: -0.2 },
			},
		});
		const retry = [...container.querySelectorAll("button")].find(
			(button) => button.textContent === "Try again",
		);
		expect(retry).toBeDefined();
		act(() => retry?.click());
		await settle();
		expect(harness.balance).toHaveBeenCalledTimes(2);
		expect(container.textContent).toContain("Experimental 0%");
	});
});
