import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import { expect, it } from "vite-plus/test";
import { diffRunnerProviders } from "./runner-policy-diff";

it("reports one change when a hidden model is added with strengths, limits, and prices", () => {
	const provider: RunnerProvider = {
		name: "Example",
		kind: "tedix_included",
		enabled: true,
		billing: "Included with Tedix",
		efforts: [],
		models: {},
	};
	const previous = {
		...platformRunnerPolicy,
		providers: { example: provider },
	};
	const next = {
		...previous,
		providers: {
			example: {
				...provider,
				models: {
					"new-model": {
						hidden: true,
						goodAt: "Summarizing long documents",
						limit: { context: 100_000, output: 10_000 },
						cost: { input: 1, output: 2 },
					},
				},
			},
		},
	};

	expect(diffRunnerProviders(previous, next)).toEqual([
		"Example: added model new-model",
	]);
});
